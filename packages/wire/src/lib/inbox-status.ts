/**
 * The ONE `tribe inbox-status --json` reader (X12). Three private copies
 * (the idle-attention hook, coordination-watch, fleet-wake) each had their own
 * shape check, so a daemon field rename was caught by at most one of them.
 * Anything that cannot answer as observed is a named refusal, never a zero.
 */

export interface TribeInboxOwedBall {
  readonly id: string
  readonly sender: string
  readonly age_ms: number
  readonly summary: string | null
  readonly alarm: boolean
}

export interface TribeInboxStatus {
  readonly session: string | null
  /** Absent when the answer carries no `unread_count`; a reader that needs it refuses on undefined. */
  readonly unreadCount?: number
  /** Absent on an older daemon; absence is UNKNOWN, never an empty set. */
  readonly unreadIds?: readonly string[]
  /** Absent when the answer carries no `owed_count`; a reader that needs it refuses on undefined. */
  readonly owedCount?: number
  /** Absent when the answer carries no valid `owed_alarm_count`; a reader that needs it refuses on undefined. */
  readonly owedAlarmCount?: number
  /** #33867: when the seat last sent a message, from the daemon's live journal.
   *  `null` when it sent none there; absent on an older daemon, which is UNKNOWN. */
  readonly ownSendTs?: number | null
  /** `null` when the answer says explicitly none; absent when the answer carries no usable value. */
  readonly oldestOwed?: TribeInboxOwedBall | null
  /** Absent when the answer carries no `owed_balls` array; malformed entries are a refusal. */
  readonly owedBalls?: readonly TribeInboxOwedBall[]
  readonly inboxWaitActive?: boolean
}

export type TribeInboxStatusParse =
  | { readonly ok: true; readonly status: TribeInboxStatus }
  | { readonly ok: false; readonly reason: string }

function readNonNegativeSafeInt(field: unknown): number | null {
  return Number.isSafeInteger(field) && (field as number) >= 0 ? (field as number) : null
}

function parseOwedBall(value: unknown): TribeInboxOwedBall | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const candidate = value as Record<string, unknown>
  if (typeof candidate.id !== "string" || candidate.id.length === 0) return null
  if (typeof candidate.sender !== "string" || candidate.sender.length === 0) return null
  if (typeof candidate.age_ms !== "number" || !Number.isFinite(candidate.age_ms) || candidate.age_ms < 0) return null
  if (candidate.summary !== null && typeof candidate.summary !== "string") return null
  if (typeof candidate.alarm !== "boolean") return null
  return {
    id: candidate.id,
    sender: candidate.sender,
    age_ms: candidate.age_ms,
    summary: candidate.summary,
    alarm: candidate.alarm,
  }
}

export function parseTribeInboxStatusJson(rawStdout: string): TribeInboxStatusParse {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawStdout) as unknown
  } catch {
    return { ok: false, reason: "source read returned malformed JSON" }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "source read returned no valid JSON object" }
  }
  const record = parsed as Record<string, unknown>
  const unreadCount = record.unread_count === undefined ? undefined : readNonNegativeSafeInt(record.unread_count)
  if (unreadCount === null) return { ok: false, reason: "source read returned no valid unread_count" }
  const owedCount = record.owed_count === undefined ? undefined : readNonNegativeSafeInt(record.owed_count)
  if (owedCount === null) return { ok: false, reason: "source read returned no valid owed_count" }
  const owedAlarmCount =
    record.owed_alarm_count === undefined ? undefined : readNonNegativeSafeInt(record.owed_alarm_count)
  if (owedAlarmCount === null) return { ok: false, reason: "source read returned no valid owed_alarm_count" }
  let ownSendTs: number | null | undefined
  if (record.own_send_ts === undefined) {
    ownSendTs = undefined
  } else if (record.own_send_ts === null) {
    ownSendTs = null
  } else {
    ownSendTs = readNonNegativeSafeInt(record.own_send_ts)
    if (ownSendTs === null) return { ok: false, reason: "source read returned no valid own_send_ts" }
  }
  let owedBalls: TribeInboxOwedBall[] | undefined
  if (record.owed_balls !== undefined) {
    if (!Array.isArray(record.owed_balls)) return { ok: false, reason: "source read returned no valid owed_balls" }
    owedBalls = []
    for (const item of record.owed_balls) {
      const ball = parseOwedBall(item)
      if (ball === null) return { ok: false, reason: "source read returned malformed owed_balls entry" }
      owedBalls.push(ball)
    }
  }
  let oldestOwed: TribeInboxOwedBall | null | undefined
  if (record.oldest_owed === undefined) {
    oldestOwed = undefined
  } else if (record.oldest_owed === null) {
    oldestOwed = null
  } else {
    const ball = parseOwedBall(record.oldest_owed)
    if (ball === null) return { ok: false, reason: "source read returned no valid oldest_owed" }
    oldestOwed = ball
  }
  const ids = record.unread_ids
  const unreadIds =
    Array.isArray(ids) && ids.every((id): id is string => typeof id === "string") ? (ids as string[]) : undefined
  return {
    ok: true,
    status: {
      session: typeof record.session === "string" && record.session.length > 0 ? record.session : null,
      ...(unreadCount === undefined ? {} : { unreadCount }),
      ...(unreadIds === undefined ? {} : { unreadIds }),
      ...(owedCount === undefined ? {} : { owedCount }),
      ...(owedAlarmCount === undefined ? {} : { owedAlarmCount }),
      ...(ownSendTs === undefined ? {} : { ownSendTs }),
      ...(oldestOwed === undefined ? {} : { oldestOwed }),
      ...(owedBalls === undefined ? {} : { owedBalls }),
      ...(typeof record.inbox_wait_active === "boolean" ? { inboxWaitActive: record.inbox_wait_active } : {}),
    },
  }
}
