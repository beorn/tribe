/**
 * #44360 tribe-ahp, lane 2: the seat list. One file names each seat this host declares (plan GO condition 4). The
 * file is the list: presence never adds a seat, it only sets the seat's wake.
 *
 * #40107: a seat's Hightea member comes from Hightea's binding (bindings.ts) when Hightea sent one; the file's own
 * `memberId` is a fallback only for a seat Hightea sent no binding for. A seat with neither is listed with no member,
 * so its owner can share it. `name` is the seat's display label only: the seat name stays its native agent id.
 *
 * A missing or unreadable file means no seats, said once by name (and again only when the reading changes), never
 * read as an empty fleet without saying so.
 */
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { BindingStore } from "./bindings.ts"
import type { AhpSeat, SeatRoster, SeatWake } from "./contract.ts"

/** The seat file's name inside Tribe's state folder. */
export const SEAT_FILE_NAME = "ahp-seats.json"

/** Hightea's limit on a member id (hi-ahp-ext ConfiguredAgentObservationSchema). */
const MEMBER_ID_MAX = 128

export interface SeatFileEntry {
  readonly seat: string
  /** The seat's display label in Hightea; absent, the seat name. Nothing keys on it. */
  readonly name?: string
  /** A member to wake this seat as when Hightea has sent no binding for it. */
  readonly memberId?: string
}

export interface SeatFile {
  readonly v: 1
  readonly workspaceId: string
  readonly seats: readonly SeatFileEntry[]
}

export type SeatFileRead =
  | { readonly ok: true; readonly file: SeatFile }
  | { readonly ok: false; readonly code: "SEAT_FILE_MISSING" | "SEAT_FILE_INVALID"; readonly message: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Parse the seat file's text. Every refusal names the field; a duplicate seat or member is refused whole. */
export function parseSeatFile(text: string): SeatFileRead {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return invalid(`not JSON (${error instanceof Error ? error.message : String(error)})`)
  }
  if (!isRecord(parsed)) return invalid("the file is not an object")
  const unknownKeys = Object.keys(parsed).filter((key) => key !== "v" && key !== "workspaceId" && key !== "seats")
  if (unknownKeys.length > 0) return invalid(`unknown keys: ${unknownKeys.join(", ")}`)
  if (parsed.v !== 1) return invalid(`v must be 1, got ${JSON.stringify(parsed.v)}`)
  if (typeof parsed.workspaceId !== "string" || parsed.workspaceId === "") {
    return invalid("workspaceId must be a non-empty string")
  }
  if (!Array.isArray(parsed.seats)) return invalid("seats must be an array")
  const seats: SeatFileEntry[] = []
  const trimmed = (value: unknown): value is string =>
    typeof value === "string" && value.trim() !== "" && value === value.trim()
  for (const [index, entry] of parsed.seats.entries()) {
    if (!isRecord(entry)) return invalid(`seats[${index}] is not an object`)
    const extra = Object.keys(entry).filter((key) => key !== "seat" && key !== "memberId" && key !== "name")
    if (extra.length > 0) return invalid(`seats[${index}] has unknown keys: ${extra.join(", ")}`)
    if (!trimmed(entry.seat)) {
      return invalid(`seats[${index}].seat must be a non-empty name with no surrounding space`)
    }
    if (entry.name !== undefined && !trimmed(entry.name)) {
      return invalid(`seats[${index}].name must be a non-empty label with no surrounding space`)
    }
    const memberId = typeof entry.memberId === "string" ? entry.memberId : undefined
    if (
      entry.memberId !== undefined &&
      (memberId === undefined || memberId === "" || memberId.length > MEMBER_ID_MAX)
    ) {
      return invalid(`seats[${index}].memberId must be a string of 1 to ${MEMBER_ID_MAX} characters`)
    }
    if (seats.some((seen) => seen.seat === entry.seat)) return invalid(`seat ${entry.seat} is listed twice`)
    if (memberId !== undefined && seats.some((seen) => seen.memberId === memberId)) {
      return invalid(`member ${memberId} is listed twice`)
    }
    seats.push({
      seat: entry.seat,
      ...(entry.name === undefined ? {} : { name: entry.name }),
      ...(memberId === undefined ? {} : { memberId }),
    })
  }
  return { ok: true, file: { v: 1, workspaceId: parsed.workspaceId, seats } }
}

function invalid(message: string): SeatFileRead {
  return { ok: false, code: "SEAT_FILE_INVALID", message }
}

/** Read the seat file at `path`. Missing and unreadable are separate refusals. */
export function readSeatFile(path: string): SeatFileRead {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return { ok: false, code: "SEAT_FILE_MISSING", message: `no seat file at ${path}` }
    return { ok: false, code: "SEAT_FILE_INVALID", message: `cannot read ${path} (${code ?? String(error)})` }
  }
  const read = parseSeatFile(text)
  return read.ok ? read : { ...read, message: `${path}: ${read.message}` }
}

export interface SeatRosterOptions {
  /** Tribe's state folder; the seat file is `<stateDir>/ahp-seats.json`. */
  readonly stateDir: string
  /** The names of the sessions connected now (the plugin api's getActiveSessions). */
  readonly presence: () => readonly string[]
  /**
   * Said once per reading: the code and message of a missing or invalid file, or the seat count once it reads. A poll
   * that threw (its read, presence, or a roster listener) is said every time, `AHP_SEATS_POLL_FAILED: …`.
   */
  readonly log: (
    event: "seat-file-refused" | "seat-file-read" | "seat-poll-failed" | "seat-member-conflict",
    detail: string,
  ) => void
  /** How often the file and presence are re-read for changes, in ms. Default 5000. */
  readonly pollMs?: number
  /**
   * #40107: Hightea's bindings (bindings.ts). A seat's binding is its member; the file's memberId is used only for a
   * seat with no binding whose member no binding names. Absent, the file's memberIds alone.
   */
  readonly bindings?: BindingStore
}

/**
 * How the seat file read last (#44360 F1, @dev/4): an unreadable file keeps the last good roster from this run, so one
 * typo never un-places every seat; with none kept, the agents read is refused by name. For the daemon's health issue.
 */
export interface SeatReading {
  readonly state: "ok" | "missing" | "unreadable"
  readonly detail: string
  /** Unreadable, and the roster still serves the last good read from this run. */
  readonly keptLast: boolean
}

export interface LoadedSeatRoster extends SeatRoster {
  /** How the seat file read last. */
  reading(): SeatReading
  /** The team the file names, or undefined while there is no readable file. */
  workspaceId(): string | undefined
  /** Stop re-reading. */
  close(): void
}

/** The roster lane 1 reads: seats from the file, wake from presence, onChange when either moves. */
export function loadSeatRoster(options: SeatRosterOptions): LoadedSeatRoster {
  const path = join(options.stateDir, SEAT_FILE_NAME)
  const listeners = new Set<() => void>()
  let file: SeatFile | undefined
  let fileStamp: string | undefined
  let lastSaid: string | undefined
  let reading: SeatReading = { state: "missing", detail: "not read yet", keptLast: false }
  let connected = new Set<string>()

  const stampOf = (): string => {
    try {
      const stat = statSync(path)
      return `${stat.mtimeMs}:${stat.size}:${stat.ino}`
    } catch {
      return "absent"
    }
  }
  const readFile = (): void => {
    fileStamp = stampOf()
    const read = readSeatFile(path)
    if (read.ok) file = read.file
    else if (read.code === "SEAT_FILE_MISSING") file = undefined
    // An unreadable file keeps the last good roster from this run (F1): one typo never un-places every seat.
    const keptLast = !read.ok && read.code === "SEAT_FILE_INVALID" && file !== undefined
    const said = read.ok
      ? `read ${read.file.seats.length} seat(s) for ${read.file.workspaceId} from ${path}`
      : `${read.code}: ${read.message}${keptLast ? `; keeping the last good ${file?.seats.length ?? 0} seat(s)` : ""}`
    reading = read.ok
      ? { state: "ok", detail: said, keptLast: false }
      : { state: read.code === "SEAT_FILE_MISSING" ? "missing" : "unreadable", detail: said, keptLast }
    if (said !== lastSaid) {
      lastSaid = said
      options.log(read.ok ? "seat-file-read" : "seat-file-refused", said)
    }
  }
  const seatNames = (): Set<string> => new Set((file?.seats ?? []).map((entry) => entry.seat))
  const connectedSeats = (): Set<string> => {
    const names = seatNames()
    return new Set(options.presence().filter((name) => names.has(name)))
  }
  // #44360 P1: the poll runs from a timer, outside any caught chain, and the daemon has no uncaughtException handler, so
  // a throw here would end the message bus for every seat. Each one is said by name and the poll goes on.
  const pollFailed = (what: string, error: unknown): void =>
    options.log(
      "seat-poll-failed",
      `AHP_SEATS_POLL_FAILED: ${what}: ${error instanceof Error ? error.message : String(error)}`,
    )
  const emit = (): void => {
    // Set#forEach visits each listener once even if one unsubscribes during the call; one that throws never stops the
    // others hearing this change.
    listeners.forEach((listener) => {
      try {
        listener()
      } catch (error) {
        pollFailed("a roster listener threw", error)
      }
    })
  }

  readFile()
  connected = connectedSeats()

  const timer = setInterval(() => {
    try {
      let changed = false
      if (stampOf() !== fileStamp) {
        const before = JSON.stringify(file ?? null)
        readFile()
        changed = JSON.stringify(file ?? null) !== before
      }
      const now = connectedSeats()
      if (now.size !== connected.size || [...now].some((name) => !connected.has(name))) changed = true
      connected = now
      if (changed) emit()
    } catch (error) {
      pollFailed("the seat poll failed", error)
    }
  }, options.pollMs ?? 5000)
  timer.unref?.()

  // A binding moves Hightea's agents read, so it is a roster change like a file edit.
  const unbound = options.bindings?.onChange(emit)
  /** Conflicts already said, so each is said once per roster (GO 1), never on every read. */
  const saidConflicts = new Set<string>()
  const conflict = (key: string, detail: string) => {
    if (saidConflicts.has(key)) return
    saidConflicts.add(key)
    options.log("seat-member-conflict", `SEAT_MEMBER_CONFLICT: ${detail}`)
  }

  /** Each seat with its member: Hightea's binding, else the file's memberId unless a binding names it elsewhere. */
  const seats = (): readonly AhpSeat[] => {
    const bound = new Map((options.bindings?.all() ?? []).map((binding) => [binding.nativeAgentId, binding.memberId]))
    const boundMembers = new Map([...bound].map(([seat, memberId]) => [memberId, seat]))
    return (file?.seats ?? []).map((entry) => {
      const binding = bound.get(entry.seat)
      let memberId = binding
      if (binding !== undefined && entry.memberId !== undefined && entry.memberId !== binding) {
        conflict(
          `${entry.seat}\0${entry.memberId}\0${binding}`,
          `seat ${entry.seat} names member ${entry.memberId} in the seat file, but Hightea bound it to member ${binding}; the binding wins`,
        )
      } else if (binding === undefined && entry.memberId !== undefined) {
        const elsewhere = boundMembers.get(entry.memberId)
        if (elsewhere === undefined) memberId = entry.memberId
        else {
          conflict(
            `${entry.seat}\0${entry.memberId}\0@${elsewhere}`,
            `seat ${entry.seat} names member ${entry.memberId} in the seat file, but Hightea bound member ${entry.memberId} to seat ${elsewhere}; the binding wins and ${entry.seat} has no member`,
          )
        }
      }
      return {
        seat: entry.seat,
        nativeAgentId: entry.seat,
        ...(entry.name === undefined ? {} : { name: entry.name }),
        ...(memberId === undefined ? {} : { memberId }),
      }
    })
  }

  return {
    seats,
    byMember: (memberId) => seats().find((seat) => seat.memberId === memberId),
    bySeat: (name) => seats().find((seat) => seat.seat === name),
    // Step 1 (@cpo/hightea e1135017): connected, idle or in a turn, is awake; anything else is unwakable. Read live, so
    // an answer never lags the poll.
    wakeOf: (seat, linkUp): SeatWake => (linkUp && options.presence().includes(seat.seat) ? "awake" : "unwakable"),
    onChange(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    reading: () => reading,
    workspaceId: () => file?.workspaceId,
    close: () => {
      clearInterval(timer)
      unbound?.()
    },
  }
}
