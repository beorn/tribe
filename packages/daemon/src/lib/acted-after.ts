/**
 * #30649, #38555: the one rule for "this seat already handled a row it was handed inline".
 *
 * A non-ball row the socket carried WITH its body (push delivery, at or below the seat's
 * `last_delivered_seq`) is handled once the same session acted strictly after the row: a later
 * non-event send, a later turn-start receipt, or a later turn-end receipt for the current launch
 * (#38555 slice 2, @cto ac37d401: a row handed inline before a turn ends was read in that turn,
 * which is how a no-reply verdict handled by text alone is retired). The health page's
 * busy-not-draining reading and the attention projection (inbox-status, default fetch,
 * inbox-wait, and so the Stop hook) all apply this one predicate, so they agree about a row.
 *
 * It is not a read receipt: a pull seat binds `$deliveredSeq = 0`, so nothing here fires for it. Nor does it for a
 * push seat whose client shows no text (`$showsText = 0`): a hosted agent's socket carries just a wakeup,
 * queued behind its running turn, so only the agent's own fetch reads a row. Neither a ball-opening (directive) row
 * nor a tracked row (`m.request` set, e.g. a verdict sent with request tracking) ever matches, so an open request
 * stays owed until settled.
 * A verdict or response settling this recipient’s request stays eligible for its own read or reply: an unrelated send
 * never retires it (320c7e3d). #42902 (@cto 6f4b2451, 3ee51b01): a turn end does, for every row the daemon had written
 * to the seat's transport before it. `recordTurnEndReceipt` stores that point as `sessions.acted_through_seq` and
 * never lowers it, so a later delivery cannot make a retired reply unread again. A seat with none retires none.
 */
import type { Database } from "bun:sqlite"
import { BALL_OPENING_TYPES } from "tribe-wire/lib/wake-read-directive"

export const BALL_OPENING_TYPES_SQL = [...BALL_OPENING_TYPES].map((type) => `'${type}'`).join(", ")

/**
 * A direct row covered by a completed socket write to this seat: `last_delivered_seq`
 * is written after a successful `socket.write()`, in the rowid/seq space shared by
 * both journal halves (`with-broadcast.ts` `persistDeliveredCursor`). `delivery = 'push'`
 * keeps an inbox-only row out of it — that row was never fanned out, whatever a
 * later delivery raised the high-water mark to.
 */
export function deliveredInlineRowSql(sequence: string): string {
  return `m.${sequence} <= $deliveredSeq
      AND m.delivery = 'push'
      AND m.type NOT IN (${BALL_OPENING_TYPES_SQL})`
}

/**
 * Retired only when the row was delivered inline (push, never pull) AND a send or receipt from
 * the same session came strictly after it (@cto 8da79000). The journal keeps no per-row delivery
 * time, so the row's send time `m.ts`, never later than its delivery, stands in for it.
 * `$sessionStartedAt` keeps a restarted session's send from retiring a row the previous session
 * was handed. A tracked row (`m.request` names the ball it opened) is never retired here: its ball
 * stays owed until settled (#38555 slice 2, @cto ac37d401). The exclusion lives here, not in
 * `deliveredInlineRowSql`, so the health page's inline grace and cause split are unchanged.
 */
export function actedSinceDeliverySql(sequence: string): string {
  const ownReply = "m.type IN ('verdict', 'response') AND m.correlated_reply_requester IS m.recipient"
  // #43321 (@cto ca910efd item 2): a response or verdict is the answer itself, so the socket writing it with its body to
  // this session (`delivered_at`, stamped per row, never by a focus skip or the bodyless catch-up) is its read.
  const deliveredAnswer =
    "m.type IN ('verdict', 'response') AND m.delivered_at IS NOT NULL AND m.delivered_at >= $sessionStartedAt"
  return `${deliveredInlineRowSql(sequence)}
      AND $showsText = 1
      AND m.request IS NULL
      AND m.ts >= $sessionStartedAt
      AND (
        (NOT (${ownReply}) AND m.ts < $actedAfter)
        OR ((${ownReply}) AND m.${sequence} <= $actedThroughSeq)
        OR (${deliveredAnswer})
      )`
}

export type ActedAfterFacts = {
  /** Latest of the seat's newest non-event send, turn-start receipt and turn-end receipt; 0 = none observed. */
  actedAfter: number
  /** When the seat's current session registered; 0 = unknown, so no row is pre-session. */
  sessionStartedAt: number
  /** #42902: the highest delivered seq a turn end came after (sessions.acted_through_seq); 0 = none. */
  actedThroughSeq: number
  /** A live push transport of the seat declares that it shows message text. */
  showsText: boolean
  /** The seat's newest non-event send alone (the health page reports it); null = none. */
  lastNonEventSendAt: number | null
}

/** The seat's session row fields the rule reads. */
export type ActedAfterSession = {
  readonly started_at: number | null
  readonly delivery: string | null
  /** 1 while a live push transport declares that it shows message text. */
  readonly shows_text: number | null
  readonly last_delivered_seq: number | null
  /** #42902: absent on a cursor read that did not select it, which counts as nothing acted through. */
  readonly acted_through_seq?: number | null
  readonly launch_id: string | null
  readonly launch_parent_pid: number | null
}

/** The bind parameters `actedSinceDeliverySql` names. */
export type ActedAfterBind = {
  $deliveredSeq: number
  $actedAfter: number
  $sessionStartedAt: number
  $actedThroughSeq: number
  $showsText: 0 | 1
}

type Statements = {
  session: ReturnType<Database["prepare"]>
  lastNonEventSend: ReturnType<Database["prepare"]>
  lastTurnStart: ReturnType<Database["prepare"]>
  lastTurnEnd: ReturnType<Database["prepare"]>
}
const statements = new WeakMap<Database, Statements>()

function prepared(db: Database): Statements {
  let found = statements.get(db)
  if (found === undefined) {
    found = {
      session: db.prepare(`
        SELECT started_at, delivery, shows_text, last_delivered_seq, acted_through_seq, launch_id, launch_parent_pid
        FROM sessions WHERE name = $session ORDER BY updated_at DESC LIMIT 1
      `),
      lastNonEventSend: db.prepare(`
        SELECT ts FROM messages WHERE sender = $session AND kind != 'event' ORDER BY ts DESC LIMIT 1
      `),
      // `session` holds the seat NAME (the dispatcher writes `client.name`), and the UNIQUE launch
      // key leads the index, so this is a seek per seat rather than a scan per row.
      lastTurnStart: db.prepare(`
        SELECT MAX(received_at) AS ts FROM turn_start_receipts
        WHERE session = $session AND launch_id = $launchId AND launch_parent_pid = $launchParentPid
      `),
      // One row per launch (primary key), written by cli_turn_end_receipt_by_launch_v1.
      lastTurnEnd: db.prepare(`
        SELECT received_at AS ts FROM turn_end_receipts
        WHERE launch_id = $launchId AND launch_parent_pid = $launchParentPid AND session = $session
      `),
    }
    statements.set(db, found)
  }
  return found
}

/** When the seat last acted (send, turn start or turn end) and when its session began. */
export function readActedAfterFacts(db: Database, session: string, row?: ActedAfterSession | null): ActedAfterFacts {
  const stmts = prepared(db)
  const cursor = row === undefined ? (stmts.session.get({ $session: session }) as ActedAfterSession | null) : row
  const lastNonEventSend = stmts.lastNonEventSend.get({ $session: session }) as { ts: number } | null
  const launch =
    cursor?.launch_id != null && cursor.launch_parent_pid != null
      ? { $session: session, $launchId: cursor.launch_id, $launchParentPid: cursor.launch_parent_pid }
      : null
  const lastTurnStart = launch === null ? null : (stmts.lastTurnStart.get(launch) as { ts: number | null } | null)
  const lastTurnEnd = launch === null ? null : (stmts.lastTurnEnd.get(launch) as { ts: number } | null)
  return {
    actedAfter: Math.max(lastNonEventSend?.ts ?? 0, lastTurnStart?.ts ?? 0, lastTurnEnd?.ts ?? 0),
    sessionStartedAt: cursor?.started_at ?? 0,
    actedThroughSeq: cursor?.acted_through_seq ?? 0,
    showsText: cursor?.shows_text === 1,
    lastNonEventSendAt: lastNonEventSend?.ts ?? null,
  }
}

/** The full bind for one seat: only an acknowledged push seat can have been handed a body. */
export function readActedAfterBind(db: Database, session: string): ActedAfterBind {
  const row = prepared(db).session.get({ $session: session }) as ActedAfterSession | null
  const facts = readActedAfterFacts(db, session, row)
  return {
    $deliveredSeq: row?.delivery === "push" ? (row.last_delivered_seq ?? 0) : 0,
    $actedAfter: facts.actedAfter,
    $sessionStartedAt: facts.sessionStartedAt,
    $actedThroughSeq: facts.actedThroughSeq,
    $showsText: facts.showsText ? 1 : 0,
  }
}

/** A turn-end receipt, stamped with the daemon's clock (the same clock `last_delivered_at` uses). */
export type TurnEndReceipt = { session: string; launchId: string; launchParentPid: number; receivedAt: number }

const turnEndStatements = new WeakMap<
  Database,
  { upsert: ReturnType<Database["prepare"]>; advance: ReturnType<Database["prepare"]> }
>()

/**
 * #38555 slice 2 keeps the launch's newest turn end; #42902 (@cto 3ee51b01) also moves `acted_through_seq` up to the
 * delivered seq, when the last socket write came strictly before this receipt. A write in the same instant or later may
 * have missed the turn, so it keeps the old value and waits for the next turn end. MAX keeps the column from ever
 * going down, so a late or out-of-order receipt cannot un-retire a row.
 */
export function recordTurnEndReceipt(db: Database, receipt: TurnEndReceipt): void {
  let stmts = turnEndStatements.get(db)
  if (stmts === undefined) {
    stmts = {
      upsert: db.prepare(`
        INSERT INTO turn_end_receipts (session, launch_id, launch_parent_pid, received_at)
        VALUES ($session, $launchId, $launchParentPid, $receivedAt)
        ON CONFLICT (launch_id, launch_parent_pid) DO UPDATE SET
          session = excluded.session,
          received_at = MAX(turn_end_receipts.received_at, excluded.received_at)
      `),
      advance: db.prepare(`
        UPDATE sessions SET acted_through_seq = MAX(COALESCE(acted_through_seq, 0), last_delivered_seq)
        WHERE name = $session AND launch_id = $launchId AND launch_parent_pid = $launchParentPid
          AND last_delivered_seq IS NOT NULL AND last_delivered_at IS NOT NULL AND last_delivered_at < $receivedAt
      `),
    }
    turnEndStatements.set(db, stmts)
  }
  const bind = {
    $session: receipt.session,
    $launchId: receipt.launchId,
    $launchParentPid: receipt.launchParentPid,
    $receivedAt: receipt.receivedAt,
  }
  db.transaction(() => {
    stmts.upsert.run(bind)
    stmts.advance.run(bind)
  })()
}
