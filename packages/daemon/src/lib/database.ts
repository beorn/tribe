/**
 * Tribe database — schema, migrations, indexes, prepared statements.
 */

import { actedSinceDeliverySql } from "./acted-after.ts"
import { Database } from "bun:sqlite"
import { assertSingleStatement } from "@bearly/sqlite"
import { TRIBE_ACTIONABLE_TYPES, TRIBE_AUTO_TRACK_TYPES } from "../../../wire/src/command-descriptors.ts"

// ---------------------------------------------------------------------------
// Schema & migrations
// ---------------------------------------------------------------------------

/**
 * #38555 slice 2 — one row per launch holding its newest turn-end receipt. The base schema and migration v48 both
 * create it from this one definition.
 */
const TURN_END_RECEIPTS_TABLE_SQL = `turn_end_receipts (
		session           TEXT NOT NULL,
		launch_id         TEXT NOT NULL,
		launch_parent_pid INTEGER NOT NULL,
		received_at       INTEGER NOT NULL,
		PRIMARY KEY (launch_id, launch_parent_pid)
	)`

/**
 * #38555 slice 3 (@cto 8c2f07eb) — per-(recipient, message_id) read marks written by receipt-bearing
 * `tribe.fetch({ ids })` reads. A high-water cursor cannot mark one id-fetched row read without swallowing older
 * unread rows (#31840), and `replay` is purely cursor-derived (handlers.ts `shownThrough`), so this table carries
 * the per-row read mark. The base schema and migration v49 both create it from this one definition.
 */
const MESSAGE_READS_TABLE_SQL = `message_reads (
		recipient   TEXT NOT NULL,
		message_id  TEXT NOT NULL,
		read_at     INTEGER NOT NULL,
		PRIMARY KEY (recipient, message_id)
	)`
const MESSAGE_READS_MESSAGE_ID_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_message_reads_message_id ON message_reads(message_id)"

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true })
  db.run("PRAGMA busy_timeout = 5000")
  db.run("PRAGMA journal_mode = WAL")
  // #43526 (@cto 93a33334): health's journal reads (unread, growth, response
  // latency) touch a ~60 MB working set; at SQLite's 2 MiB default every 60 s
  // memo recompute re-reads it. Measured on a 2.83 GB live copy with roster and
  // churn: expiry 60.63 -> 0.77 MB and 614 -> 86 ms, at ~65 MB peak RSS; 96 MiB
  // gave no further gain. Per-connection, so it is restated at every open.
  db.run("PRAGMA cache_size = -65536")

  // Acquire the writer lock before reading the version. A second opener must
  // see the committed version, not choose migrations from a stale read.
  try {
    db.run("BEGIN IMMEDIATE")
  } catch (error) {
    db.close()
    if ((error as { code?: string }).code === "SQLITE_BUSY") {
      throw new Error(`Tribe schema migration lock unavailable after waiting up to 5000 ms: ${path}`, {
        cause: error,
      })
    }
    throw error
  }

  try {
    // legacy wire/storage spelling of instanceId
    db.run(`CREATE TABLE IF NOT EXISTS sessions (
		id         TEXT PRIMARY KEY,
		name       TEXT NOT NULL UNIQUE,
		role       TEXT NOT NULL,
		domains    TEXT NOT NULL DEFAULT '[]',
		principal_class TEXT NOT NULL DEFAULT 'agent',
		pid        INTEGER NOT NULL,
		cwd        TEXT,
		project_id TEXT,
		claude_session_id TEXT,
		claude_session_name TEXT,
		identity_token TEXT,
		mailbox_authority_hash TEXT,
		identity_sid TEXT,
		verified_id_token TEXT,
		identity_gen INTEGER,
		launch_id TEXT,
		launch_parent_pid INTEGER,
		launch_parent_start_time TEXT,
		started_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		last_delivered_ts INTEGER,
		last_delivered_seq INTEGER NOT NULL DEFAULT 0,
		last_inbox_pull_seq INTEGER NOT NULL DEFAULT 0,
		filter_mode  TEXT NOT NULL DEFAULT 'normal',
		filter_until INTEGER,
		filter_mute TEXT,
		delivery     TEXT NOT NULL DEFAULT 'push',
		account    TEXT,
		provider   TEXT,
		adapter_exit_record TEXT,
		participant_grant TEXT
	)`)

    // Migrations table — tracks schema version so we can evolve the DB without
    // relying on try/catch soup. Each row in MIGRATIONS is run exactly once,
    // in order, for databases whose version < migration.version. Fresh installs
    // skip all migrations because the CREATE TABLE statements above already
    // reflect the latest schema.
    db.run("CREATE TABLE IF NOT EXISTS _schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    const versionRow = db.prepare("SELECT value FROM _schema_meta WHERE key = 'version'").get() as {
      value: string
    } | null
    const currentVersion = versionRow ? Number(versionRow.value) : 0

    for (const migration of MIGRATIONS) {
      if (migration.version <= currentVersion) continue
      migration.up(db)
    }
    const latestMigration = MIGRATIONS.at(-1)
    if (latestMigration !== undefined && latestMigration.version > currentVersion) {
      const latest = latestMigration.version
      db.run("INSERT INTO _schema_meta (key, value) VALUES ('version', $v) ON CONFLICT(key) DO UPDATE SET value = $v", {
        $v: String(latest),
      } as never)
    } else if (versionRow === null && latestMigration !== undefined) {
      // Fresh install — stamp the current version so future migrations start from here.
      const latest = latestMigration.version
      db.run("INSERT OR IGNORE INTO _schema_meta (key, value) VALUES ('version', $v)", {
        $v: String(latest),
      } as never)
    }

    // The legacy index is retired on every open. Keep its removal atomic with
    // the migration decision and version stamp, including already-current DBs.
    db.run("DROP INDEX IF EXISTS idx_messages_plugin_kind_ts")
    db.run("COMMIT")
  } catch (error) {
    if (db.inTransaction) db.run("ROLLBACK")
    db.close()
    throw error
  }

  db.run(`CREATE TABLE IF NOT EXISTS messages (
		rowid      INTEGER PRIMARY KEY AUTOINCREMENT,
		id         TEXT NOT NULL UNIQUE,
		type       TEXT NOT NULL,
		sender     TEXT NOT NULL,
		recipient  TEXT NOT NULL,
		kind       TEXT NOT NULL DEFAULT 'direct',
		content    TEXT NOT NULL,
		bead_id    TEXT,
		ref        TEXT,
		ts         INTEGER NOT NULL,
		delivery   TEXT NOT NULL DEFAULT 'push',
		topic      TEXT,
		room_id    TEXT,
		request    TEXT,
		reply      TEXT,
		correlated_reply_requester TEXT,
		summary    TEXT,
		session_id TEXT,
		attention_required INTEGER NOT NULL DEFAULT 0,
		wakes_owner INTEGER NOT NULL DEFAULT 0,
		is_incident INTEGER NOT NULL DEFAULT 0,
		sender_authority TEXT,
		incident_data TEXT,
		incident_via TEXT,
		alarm TEXT,
		delivered_at INTEGER
	)`)

  db.run(`CREATE TABLE IF NOT EXISTS messages_archive (
		seq         INTEGER NOT NULL,
		id          TEXT PRIMARY KEY,
		type        TEXT NOT NULL,
		sender      TEXT NOT NULL,
		recipient   TEXT NOT NULL,
		kind        TEXT NOT NULL DEFAULT 'direct',
		content     TEXT NOT NULL,
		bead_id     TEXT,
		ref         TEXT,
		ts          INTEGER NOT NULL,
		delivery    TEXT NOT NULL DEFAULT 'push',
		topic       TEXT,
		room_id     TEXT,
		archived_at INTEGER NOT NULL,
		request     TEXT,
		reply       TEXT,
		correlated_reply_requester TEXT,
		summary     TEXT,
		session_id  TEXT,
		attention_required INTEGER NOT NULL DEFAULT 0,
		wakes_owner INTEGER NOT NULL DEFAULT 0,
		is_incident INTEGER NOT NULL DEFAULT 0,
		sender_authority TEXT,
		incident_data TEXT,
		incident_via TEXT,
		alarm TEXT,
		delivered_at INTEGER
	)`)

  // Ball-tracker: per-(request_id, recipient) row for every open request.
  // See @km/tribe/message-ball-tracker. Sender opens a tracked request by
  // sending a message with `request=<id>`; recipient closes it by replying
  // with the structured `reply` field (CLI: `--reply`). Multi-target
  // (`to: [...]`) and broadcast (`to: "*"`)
  // both produce one row per resolved recipient.
  db.run(`CREATE TABLE IF NOT EXISTS pending_request (
		request_id TEXT NOT NULL,
		recipient  TEXT NOT NULL,
		sender     TEXT NOT NULL,
		opened_at  INTEGER NOT NULL,
		expires_at INTEGER,
		message_id TEXT NOT NULL,
		fanout     TEXT NOT NULL DEFAULT 'first',
		request_kind TEXT NOT NULL DEFAULT 'request' CHECK (request_kind IN ('request', 'incident', 'solicitation')),
		PRIMARY KEY (request_id, recipient)
	)`)
  // #34150 — solicitation lifecycle state that is not a ball: the owner
  // snapshot a claim must restore on return-to-open, who declined (never
  // re-woken), and who currently holds the claim. One row per solicitation,
  // written in the same transaction as its pending_request rows.
  db.run(`CREATE TABLE IF NOT EXISTS solicitation_meta (
		request_id TEXT PRIMARY KEY,
		sender     TEXT NOT NULL,
		message_id TEXT NOT NULL,
		owners     TEXT NOT NULL,
		declined   TEXT NOT NULL DEFAULT '[]',
		claimed_by TEXT,
		epoch      INTEGER NOT NULL DEFAULT 1
	)`)

  // `cursors` and `reads` tables removed by migration v9 — the event-bus
  // (km-tribe.event-bus) made them vestigial: per-session delivery state now
  // lives on `sessions.last_delivered_seq`, and read-receipts were never
  // written by the post-event-bus code path. Fresh installs never create them.

  // 19442 undead reframe — durable per-RECIPIENT attention mailbox. One row
  // per mailbox name; `last_actionable_seq` is the highest durable-attention
  // rowid (direct request/query/verdict/assign/response) acknowledged for that
  // name. Keyed by recipient — NOT session — so rename/rejoin/takeover retain
  // the mailbox and recovery never needs to rewind a session's ambient cursor.
  db.run(`CREATE TABLE IF NOT EXISTS mailbox_cursors (
		recipient           TEXT PRIMARY KEY,
		last_actionable_seq INTEGER NOT NULL DEFAULT 0,
		updated_at          INTEGER NOT NULL,
		last_attention_read_at INTEGER
	)`)

  // 21576 S3 — daemon-authenticated provider turn-start receipts. Identity is
  // stamped from the registered connection; callers cannot self-assert the
  // launch/session columns. Provider turns are idempotent within one launch.
  db.run(`CREATE TABLE IF NOT EXISTS turn_start_receipts (
		receipt_seq          INTEGER PRIMARY KEY AUTOINCREMENT,
		session              TEXT NOT NULL,
		launch_id            TEXT NOT NULL,
		launch_parent_pid    INTEGER NOT NULL,
		controller_session_id TEXT NOT NULL,
		provider_session_id  TEXT NOT NULL,
		provider_turn_id     TEXT NOT NULL,
		started_at           INTEGER NOT NULL,
		received_at          INTEGER NOT NULL,
		UNIQUE (launch_id, launch_parent_pid, provider_session_id, provider_turn_id)
	)`)

  // #38555 slice 2 — a launch's newest turn-end receipt, written by
  // `cli_turn_end_receipt_by_launch_v1` (the Stop hook's `tribe turn-ended`).
  // Identity comes from the token-verified launch row, never the caller, and
  // `received_at` is daemon time. One row per launch: acted-after.ts reads only
  // the newest, so the table grows with launches, not turns.
  db.run(assertSingleStatement(`CREATE TABLE IF NOT EXISTS ${TURN_END_RECEIPTS_TABLE_SQL}`))

  // #38555 slice 3 — per-row id-fetch read marks (IMAP \Seen). Cleaned up by
  // retention when archived messages are deleted.
  db.run(assertSingleStatement(`CREATE TABLE IF NOT EXISTS ${MESSAGE_READS_TABLE_SQL}`))
  db.run(assertSingleStatement(MESSAGE_READS_MESSAGE_ID_INDEX_SQL))

  // 21757 — retention's prune notice. When the archive-move phase takes an
  // unread direct actionable away from a recipient that has not read its
  // mailbox inside the retention live window, the loss is recorded here per
  // recipient and surfaced on that recipient's next canonical attention
  // read, then cleared. A returning seat is told how many rows it can no
  // longer see in attention and before which timestamp; it never starts
  // silently at a new floor. Written by retention.ts, read and cleared by
  // handlers.ts readAttentionProjection.
  db.run(`CREATE TABLE IF NOT EXISTS mailbox_prunes (
		recipient      TEXT PRIMARY KEY,
		pruned_count   INTEGER NOT NULL,
		pruned_before  INTEGER NOT NULL,
		recorded_at    INTEGER NOT NULL
	)`)

  db.run(`CREATE TABLE IF NOT EXISTS retros (
		id          TEXT PRIMARY KEY,
		tribe_start INTEGER NOT NULL,
		tribe_end   INTEGER NOT NULL,
		members     TEXT NOT NULL,
		metrics     TEXT NOT NULL,
		lessons     TEXT NOT NULL,
		full_md     TEXT NOT NULL,
		ts          INTEGER NOT NULL
	)`)

  // Dedup table — atomic INSERT OR IGNORE prevents race-condition duplicates
  db.run(`CREATE TABLE IF NOT EXISTS dedup (
		key        TEXT PRIMARY KEY,
		session_id TEXT NOT NULL,
		ts         INTEGER NOT NULL
	)`)

  db.run(`CREATE TABLE IF NOT EXISTS coordination (
		project_id  TEXT NOT NULL,
		key         TEXT NOT NULL,
		value       TEXT,
		updated_by  TEXT,
		updated_at  INTEGER,
		PRIMARY KEY (project_id, key)
	)`)

  // Matrix-shape primitives (km-tribe.event-classification): rooms scope events
  // for future multi-room support; today every project has one synthetic room.
  db.run(`CREATE TABLE IF NOT EXISTS rooms (
		id           TEXT PRIMARY KEY,
		project_id   TEXT,
		name         TEXT,
		created_at   INTEGER NOT NULL,
		creator_id   TEXT,
		metadata     TEXT
	)`)
  db.run(`CREATE TABLE IF NOT EXISTS room_members (
		room_id     TEXT NOT NULL,
		session_id  TEXT NOT NULL,
		joined_at   INTEGER NOT NULL,
		role        TEXT NOT NULL DEFAULT 'member',
		PRIMARY KEY (room_id, session_id)
	)`)

  // `dismissals` table was dropped by migration v11 — ambient classification
  // + the inbox cursor already cover the audit / "ignored event" use case.

  // `event_log` was merged into `messages WHERE kind='event'` by migration v8
  // (km-tribe.polish-sweep item 9). Fresh installs get only the messages table;
  // existing databases retain their event_log rows via the v8 backfill.

  // Create indexes if they don't exist
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_recipient_ts ON messages(recipient, ts)")
  // #43449: a fetch reads `rowid > $since AND recipient IN ($name, '*')`. On (recipient, ts) the rowid cursor sits
  // behind ts and cannot bound the walk, so every fetch read the seat's whole mailbox plus every broadcast (about
  // 10 MB on the live db). On (recipient) the implicit trailing rowid lets the cursor bound it.
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_recipient_seq ON messages(recipient)")
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender)")
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_type_ts ON messages(type, ts)")
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_kind_ts ON messages(kind, ts)")
  db.run("CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at)")
  db.run("CREATE INDEX IF NOT EXISTS idx_sessions_identity ON sessions(identity_token)")
  db.run(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_mailbox_authority ON sessions(mailbox_authority_hash) WHERE mailbox_authority_hash IS NOT NULL",
  )
  db.run("CREATE INDEX IF NOT EXISTS idx_sessions_launch_identity ON sessions(name, launch_id, launch_parent_pid)")
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts)")
  // Leading-column index on launch_id. idx_sessions_launch_identity leads with
  // `name`, so it cannot serve a launch_id predicate — managed-inbox routing
  // scanned the whole sessions table on every request.
  db.run("CREATE INDEX IF NOT EXISTS idx_sessions_launch_id ON sessions(launch_id)")
  // No index is added for countDurableSessionRows. Measured: its plan is
  // already "SCAN sessions USING COVERING INDEX idx_sessions_launch_identity",
  // and a COUNT still visits every matching entry, so no index makes it
  // sub-linear — a partial index was tried, was never chosen by the planner,
  // and would only have added write amplification to every registration. The
  // row count it walks is bounded by the disconnect-driven collection above
  // instead. See the wedge report for the numbers.
  db.run("CREATE INDEX IF NOT EXISTS idx_coordination_project ON coordination(project_id)")
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_delivery_ts ON messages(delivery, ts)")
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_topic_ts ON messages(topic, ts)")
  // 44817: a topic-filtered `tribe fetch` paged every non-event row (rowid DESC, 500 at a time) and ran the glob
  // in JS, so a topic with no rows walked all of `messages` (~690 ms warm on a copy; past the 10 s client timeout
  // live). The handler now pushes `topic = ?`, `topic IN (...)` and glob literal-prefix GLOB seeks into SQL; this
  // partial index (kind != 'event', the same predicate the handler repeats) serves them newest-first, no temp sort.
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_topic_rowid_nonevent ON messages(topic, rowid) WHERE kind != 'event'")
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_room_ts ON messages(room_id, ts)")
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_archive_ts ON messages_archive(ts)")
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_archive_seq ON messages_archive(seq)")
  // The all-kind inbox backlog count reads recipient/seq plus scalar fields,
  // never content. A seq-only seek rereads unrelated archived payloads for an
  // old disconnected cursor; keep that existing count inside a covering index
  // on both tiers (messages + messages_archive). Without the live-table twin,
  // `lagQueryMessages` fell back to non-covering `idx_messages_recipient_kind`
  // and paid thousands of random heap lookups per seat (hab-alarm-d1df1577:
  // 2.8 s idle / 5.8-7.3 s under load across ~65 declared seats).
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_inbox_lag ON messages(recipient, rowid, kind, sender, ts) WHERE kind IN ('direct', 'broadcast')",
  )
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_archive_inbox_lag ON messages_archive(recipient, seq, kind, sender, ts) WHERE kind IN ('direct', 'broadcast')",
  )
  // 27882: the health projection's 7d growth window filters messages_archive by
  // `archived_at`; unindexed, both its COUNT and its byte-SUM scanned the whole
  // archive on every health call. The per-session last-message probe ordered by
  // `ts` after a `sender` seek, re-sorting each sender's rows into a TEMP B-TREE.
  // A pre-v14 `messages_archive` has no `archived_at`; skip the index rather
  // than throw on an open (27882).
  if (tableColumnNames(db, "messages_archive").has("archived_at")) {
    db.run("CREATE INDEX IF NOT EXISTS idx_messages_archive_archived_at ON messages_archive(archived_at)")
  }
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_sender_ts ON messages(sender, ts DESC)")
  // #43449: send admission's recent-senders directory (RECENT_SENDERS_SQL) reads this index INDEXED BY, as a
  // covering range over the 4-hour window. Without it the UNION walked all of idx_messages_sender_ts on every send.
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_ts_sender ON messages(ts, sender)")
  // 34062: `tribe log --ref-prefix/--reply-prefix` filtered with `substr(col,1,length(?)) = ?`, which no
  // index can serve. A no-match prefix walked all of `messages` (~10.6 s live) and, on the single event
  // loop, queued every other call behind it to the 10 s client timeout. The handler now range-seeks
  // `col >= p AND col < upper(p)`, which these partial indexes serve (planner: SEARCH ... (col>? AND col<?)).
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_ref ON messages(ref) WHERE ref IS NOT NULL")
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(reply) WHERE reply IS NOT NULL")
  // `messages` has idx_messages_recipient_kind, but the archive had no
  // recipient-led index, so the per-session inbox-lag "oldest actionable"
  // probe walked the archive from the session's cursor — a full 872k-row scan
  // for a seat with no archived rows at all. Partial on the attention
  // predicate so the correlated retirement probes cannot use it (they keep
  // their own (sender, recipient, reply/ref) indexes) and stay linear.
  db.run(
    assertSingleStatement(
      `CREATE INDEX IF NOT EXISTS idx_messages_archive_attention ON messages_archive(recipient, seq) WHERE kind = 'direct' AND ${ATTENTION_PREDICATE_SQL}`,
    ),
  )
  // RPC expiry checks and membership departure checks probe event facts by
  // type/ref. Share the keyed access path across both consumers and tiers.
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_event_type_ref_ts ON messages(type, ref, ts DESC) WHERE kind = 'event'",
  )
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_archive_event_type_ref_ts ON messages_archive(type, ref, ts DESC) WHERE kind = 'event'",
  )
  db.run("CREATE INDEX IF NOT EXISTS idx_pending_recipient ON pending_request(recipient)")
  db.run("CREATE INDEX IF NOT EXISTS idx_pending_sender ON pending_request(sender)")
  // Journal retention's ball-tracker exclusion (retention.ts): before hard-
  // deleting a messages_archive row, the sweep checks whether any open
  // pending_request still points at it via message_id. Without a
  // message_id-leading index that NOT EXISTS probe is a full table scan of
  // pending_request per candidate row, once per sweep tick.
  db.run("CREATE INDEX IF NOT EXISTS idx_pending_message_id ON pending_request(message_id)")
  // The two indexes the attention projection needs. Every statement built on
  // `unretiredAttentionPredicateSql` reads the journal twice over — once to
  // find a seat's candidate messages, once per candidate to ask whether a
  // reply already retired it — and without these both halves degraded into
  // journal-wide scans. Measured on the live 105MB journal (105,167 messages,
  // @chief holding 31,345 of them): ONE inbox-wait for @chief cost 590,084
  // read syscalls, 2,059 MB of page reads and 326 ms of CPU, which held the
  // daemon at ~623,000 reads/second and two thirds of a core indefinitely.
  // Both drop to nil with these present. See attention-scan-bounded.test.ts,
  // which pins each growth term with its own probe.
  //
  // Retirement lookup. The predicate is a correlated NOT EXISTS keyed on
  // (sender, recipient, reply); the closest index was idx_messages_sender, so
  // each candidate row re-scanned everything its counterpart had ever sent —
  // the quadratic term, worst exactly on the busiest seat. Partial because
  // only reply-bearing directs can retire anything: 2,600 of 105,167 rows
  // live, so it costs almost nothing to carry and stays covering.
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_reply_retire ON messages(sender, recipient, reply) WHERE kind = 'direct' AND reply IS NOT NULL",
  )
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_status_ref_retire ON messages(sender, recipient, ref) WHERE kind = 'direct' AND type = 'status' AND ref IS NOT NULL",
  )
  // #43321: the owner's answer naming a request by ref (status or response) reads it. Its probe says
  // `type IN ('status', 'response')`, which the status-only index above cannot serve: without this one the
  // archive half was a full SCAN per probe, and the daemon read about 4 GB/s (stop-the-line 2026-12-09 23:18).
  // SQLite uses a partial index only when the query repeats its WHERE term, so the two must stay identical.
  db.run(
    assertSingleStatement(
      `CREATE INDEX IF NOT EXISTS idx_messages_answer_ref_read ON messages(sender, recipient, ref) WHERE ${ANSWER_REF_READ_WHERE_SQL}`,
    ),
  )
  // Outer drive. Without a recipient-leading index the planner chose
  // idx_messages_kind_ts and walked every direct message in the journal, then
  // sorted through a temp B-tree so `ORDER BY rowid DESC LIMIT 1` could not
  // short-circuit — a seat with no mail paid the same full walk as @chief.
  // Trailing rowid makes each seat's slice already rowid-ordered, so the walk
  // stops at the first hit. Deliberately NOT (recipient, kind, type): an
  // `IN`-list on the last column iterates per value, which reintroduces the
  // sort this exists to remove.
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_recipient_kind ON messages(recipient, kind)")
  // #43526 (@cto 72857997): the fleet unread read walks one entry per direct row
  // of every listener (59 MB on a 2.8 GB copy). This partial index holds only the
  // rows the unread predicates can count — an actionable/attention direct message —
  // keyed (recipient, rowid) so the mailbox cursor is an index range. Enumerating
  // recipients from it is exact for the unread list: a count above zero implies
  // this predicate, and tracked-ball recipients come from pending_request below.
  db.run(
    assertSingleStatement(`CREATE INDEX IF NOT EXISTS idx_messages_unread_candidates ON messages(recipient, rowid)
    WHERE kind = 'direct' AND (${ATTENTION_PREDICATE_SQL})`),
  )
  // #43526 (@cto f992c278): the per-mailbox count walked idx_messages_unread_candidates
  // and then read one message page per candidate row just to fetch sender/ts/id and
  // re-check type — 19.96 MB across 78 mailboxes on the 2.83 GB copy, 8.05 MB for
  // yrd-hightea's 2,095 rows alone. This covering sibling carries every column the
  // count reads, so the same scan is index-only (2.85 MB, measured). The small
  // (recipient, rowid) index above stays: the fleet recipients enumeration scans it
  // and a wider entry would only make that scan read more.
  db.run(
    assertSingleStatement(`CREATE INDEX IF NOT EXISTS idx_messages_unread_counts
    ON messages(recipient, rowid, id, ts, sender, type, attention_required, request, ref, is_incident)
    WHERE kind = 'direct' AND (${ATTENTION_PREDICATE_SQL})`),
  )
  // #44810 (@cto 3bb95697): the broadcast arm of the attention read walks every
  // `recipient = '*'` row above the seat's broadcast cursor to reach the handful that
  // are actionable. That cursor falls back to 0 for a principal with no session row,
  // so the walk covers the whole broadcast history: measured 20.5 MB per call for
  // habmod, 10.5 for silvercode, 10.0 for yrd-hightea. This partial rowid index holds
  // only the rows that arm can match (121 today), so the same scan is a rowid range
  // over that small set. The predicate is the arm's own constant filter; both arms
  // keep every non-constant predicate (sender, explicit read, cursor, acted-after) in
  // the query, so the index narrows candidates without changing an answer.
  db.run(
    assertSingleStatement(`CREATE INDEX IF NOT EXISTS idx_messages_broadcast_attention ON messages(rowid)
    WHERE recipient = '*' AND kind = 'broadcast' AND attention_required = 1`),
  )
  // The archive half of the same retirement lookup. A reply that has already
  // been archived still retires its request, so the journal-sourced predicate
  // probes both tables; without this the archived half stayed a full scan and
  // simply moved the stall rather than removing it.
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_archive_reply_retire ON messages_archive(sender, recipient, reply) WHERE kind = 'direct' AND reply IS NOT NULL",
  )
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_archive_status_ref_retire ON messages_archive(sender, recipient, ref) WHERE kind = 'direct' AND type = 'status' AND ref IS NOT NULL",
  )
  db.run(
    assertSingleStatement(
      `CREATE INDEX IF NOT EXISTS idx_messages_archive_answer_ref_read ON messages_archive(sender, recipient, ref) WHERE ${ANSWER_REF_READ_WHERE_SQL}`,
    ),
  )
  // The health response-latency projection pairs every in-window response with
  // the request it answers (`reply = request`) once per physical table. No
  // index led with `request`, so that half of the join was a scan of the whole
  // journal — measured 470,867 page reads (~1.9 GB) for ONE tribe.health call
  // with zero connected sessions (24284, @cto ruling 2026-10-03). Partial
  // because only reply/request-bearing rows can be a request half; both tables
  // need one, or the archived half simply moves the scan. Migration v39
  // declares the same pair for databases that predate it.
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_request ON messages(request) WHERE request IS NOT NULL")
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_archive_request ON messages_archive(request) WHERE request IS NOT NULL",
  )
  // 33643: the same projection read every in-window row WHOLE: `reply`, `ts` and `type` sit after `content` in
  // the row, so each response and each matched request walked its content's overflow chain (73 MB per call on the
  // 1.7 GB live store). These partial indexes carry every column the projection reads, so it never opens a row.
  // Migration v42 declares the same four for databases that predate them.
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_reply_cover ON messages(ts, reply, sender) WHERE reply IS NOT NULL")
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_archive_reply_cover ON messages_archive(ts, reply, sender) WHERE reply IS NOT NULL",
  )
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_request_cover ON messages(request, ts, type) WHERE request IS NOT NULL",
  )
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_archive_request_cover ON messages_archive(request, ts, type) WHERE request IS NOT NULL",
  )
  // 34009: the response-latency projection excludes pairs whose request is an incident edge. Incident edges are a
  // tiny population (measured 28,348 rows against a 1.79 GB store), so a partial index over them lets the
  // projection test a pair with an index-only probe instead of reading the request row (whose `content` sits before
  // `is_incident` and would walk an overflow chain). Migration v44 declares the same pair.
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_incident_request ON messages(request) WHERE is_incident = 1 AND request IS NOT NULL",
  )
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_messages_archive_incident_request ON messages_archive(request) WHERE is_incident = 1 AND request IS NOT NULL",
  )
  // 33650: the owed expired view seeks one obligation's outcome facts by their
  // payload request_id and its replies by the ids they answer, in both tiers,
  // instead of folding the whole journal. Migration v45 declares the same four.
  for (const table of ["messages", "messages_archive"] as const) {
    db.run(assertSingleStatement(ballFactRequestIndexSql(table)))
    db.run(assertSingleStatement(directReplyIndexSql(table)))
  }

  return db
}

/** Columns present on an existing table, or an empty set when it is absent.
 * A legacy `messages_archive` can predate a column its CREATE TABLE now names
 * (v14 uses CREATE TABLE IF NOT EXISTS, so it never back-fills `archived_at`),
 * so an index over it must check the column, not only the table (27882). */
function tableColumnNames(db: Database, table: string): ReadonlySet<string> {
  return new Set(
    (db.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  )
}

// ---------------------------------------------------------------------------
// Migrations — ordered, versioned, idempotent. `openDatabase` runs everything
// with `version > _schema_meta.version` (stored as a string in that table);
// fresh installs skip the list because the CREATE TABLE statements already
// reflect the latest schema. Add new migrations at the end with the next
// integer; never reorder existing ones.
// ---------------------------------------------------------------------------

type Migration = { version: number; name: string; up(db: Database): void }

/** Read a non-negative cursor high-water mark from an optional legacy table.
 * Migrations must tolerate partially-created databases left by older daemons,
 * but a present cursor with an invalid numeric shape is corruption and must
 * fail loud rather than silently reusing message sequence numbers. */
function optionalCursorMax(db: Database, table: string, column: string): number {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table) as {
    name: string
  } | null
  if (exists === null) return 0

  const columns = new Set(
    (db.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  )
  if (!columns.has(column)) return 0

  const row = db.prepare(assertSingleStatement(`SELECT COALESCE(MAX(${column}), 0) AS value FROM ${table}`)).get() as {
    value: number
  }
  if (!Number.isSafeInteger(row.value) || row.value < 0) {
    throw new Error(`invalid ${table}.${column} cursor high-water mark: ${String(row.value)}`)
  }
  return row.value
}

/**
 * The one line a store that no longer has launch_renames answers. Folding nothing has nothing to say, so migration
 * 57 treats this no-op as silence rather than a console warning (#43676).
 */
const LAUNCH_RENAMES_ALREADY_GONE = "launch_renames converge: table already gone, nothing to fold"

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "add-sessions-optional-columns",
    up(db) {
      // Introspect rather than try/catch — keeps the upgrade silent on fresh
      // installs (CREATE TABLE already has these columns) and surgical on old
      // ones (only ADD what's missing).
      const cols = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((r) => r.name),
      )
      const wanted: ReadonlyArray<readonly [string, string]> = [
        ["project_id", "TEXT"],
        ["claude_session_id", "TEXT"],
        ["claude_session_name", "TEXT"],
        ["last_delivered_ts", "INTEGER"],
        ["last_delivered_seq", "INTEGER DEFAULT 0"],
      ]
      for (const [name, spec] of wanted) {
        if (!cols.has(name)) db.run(assertSingleStatement(`ALTER TABLE sessions ADD COLUMN ${name} ${spec}`))
      }
    },
  },
  {
    version: 2,
    name: "rename-heartbeat-to-updated-at-drop-pruned-at",
    up(db) {
      // Phase 2 of km-tribe.plateau: liveness is in-memory (clients Map),
      // not a periodic DB timer.
      try {
        db.run("ALTER TABLE sessions RENAME COLUMN heartbeat TO updated_at")
      } catch {
        /* already renamed */
      }
      try {
        db.run("ALTER TABLE sessions DROP COLUMN pruned_at")
      } catch {
        /* already dropped */
      }
      try {
        db.run("DROP INDEX IF EXISTS idx_sessions_pruned")
      } catch {
        /* ignore */
      }
    },
  },
  {
    version: 3,
    name: "collapse-events-into-messages",
    up(db) {
      // Phase 4 of km-tribe.plateau: each event row becomes a message with
      // type "event.<orig-type>", sender=<session>, recipient="log".
      try {
        db.run(`
          INSERT INTO messages (id, type, sender, recipient, content, bead_id, ref, ts)
          SELECT id, 'event.' || type, COALESCE(session, 'unknown'), 'log',
                 COALESCE(data, ''), bead_id, NULL, ts
          FROM events
        `)
        db.run("DROP TABLE events")
      } catch {
        /* fresh install or already migrated */
      }
    },
  },
  {
    version: 4,
    name: "drop-aliases",
    up(db) {
      // Phase 4 of km-tribe.plateau: renames update sessions.name in place.
      db.run("DROP TABLE IF EXISTS aliases")
    },
  },
  {
    version: 5,
    name: "drop-leadership-vestige",
    up(db) {
      // Phase 1 of km-tribe.plateau: chief is derived from connection order.
      // Old deployments still have a vestigial leadership row — drop it so no
      // ghost state can confuse a future schema read.
      db.run("DROP TABLE IF EXISTS leadership")
    },
  },
  {
    version: 6,
    name: "add-sessions-identity-token",
    up(db) {
      // Phase 1.5 of km-tribe.plateau: stable session identity across Claude
      // Code restarts. The proxy hashes (claude_session_id, project_path,
      // role_hint) and sends the result on register; the daemon adopts the
      // prior sessionId + name + role + cursor when the token matches an
      // inactive row.
      try {
        db.run("ALTER TABLE sessions ADD COLUMN identity_token TEXT")
      } catch {
        /* exists */
      }
      db.run("CREATE INDEX IF NOT EXISTS idx_sessions_identity ON sessions(identity_token)")
    },
  },
  {
    version: 7,
    name: "add-messages-kind-replace-log-sentinel",
    up(db) {
      // km-tribe.polish-sweep item 3: replace the `recipient='log'` string
      // sentinel with a typed `kind` column. Recipients go back to being real
      // names (session id or '*'); delivery filters on `kind='event'` to skip
      // journal rows.
      //
      // Fresh installs reach this point before the CREATE TABLE for messages
      // runs below — we guard by checking sqlite_master so the ALTER is only
      // issued against a pre-existing table. Fresh installs get the `kind`
      // column from the CREATE TABLE itself.
      const hasMessages = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get() as {
        name: string
      } | null
      if (!hasMessages) return
      const cols = new Set(
        (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((r) => r.name),
      )
      if (!cols.has("kind")) {
        db.run("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'direct'")
      }
      // Backfill: event rows (recipient='log') become kind='event' with recipient='*'.
      db.run("UPDATE messages SET kind = 'event' WHERE recipient = 'log'")
      db.run("UPDATE messages SET recipient = '*' WHERE recipient = 'log'")
      // Broadcasts to '*' that aren't events get tagged as kind='broadcast'
      // so the typed column is maximally informative after migration.
      db.run("UPDATE messages SET kind = 'broadcast' WHERE recipient = '*' AND kind = 'direct'")
    },
  },
  {
    version: 8,
    name: "merge-event-log-into-messages",
    up(db) {
      // km-tribe.polish-sweep item 9: `event_log` is redundant with
      // `messages WHERE kind='event'` (after v7) — logEvent() already writes
      // every event into `messages` on the current code path. The dual write
      // served observability in an earlier era; now the single source of truth
      // is `messages`. Backfill any orphan rows (events that never made it
      // into `messages`), then drop the table and its indexes.
      const hasEventLog = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='event_log'")
        .get() as { name: string } | null
      if (!hasEventLog) return
      // Backfill: any event_log row whose (ts, type) isn't represented as a
      // messages event row becomes one. We match conservatively on (ts, type)
      // — collisions are astronomically unlikely, and an accidental duplicate
      // is far less harmful than a silent data loss.
      db.run(`
        INSERT INTO messages (id, type, sender, recipient, kind, content, bead_id, ref, ts)
        SELECT
          lower(hex(randomblob(16))),
          'event.' || COALESCE(el.type, 'unknown'),
          COALESCE(s.name, 'unknown'),
          '*',
          'event',
          COALESCE(el.meta, ''),
          NULL,
          NULL,
          el.ts
        FROM event_log el
        LEFT JOIN sessions s ON s.id = el.session_id
        WHERE NOT EXISTS (
          SELECT 1 FROM messages m
          WHERE m.kind = 'event'
            AND m.ts = el.ts
            AND m.type = 'event.' || COALESCE(el.type, 'unknown')
        )
      `)
      db.run("DROP INDEX IF EXISTS idx_event_log_project_ts")
      db.run("DROP INDEX IF EXISTS idx_event_log_type")
      db.run("DROP TABLE event_log")
    },
  },
  {
    version: 9,
    name: "drop-cursors-and-reads",
    up(db) {
      // km-tribe.delivery-correctness P1.3: the event-bus (km-tribe.event-bus)
      // moved per-session delivery state onto `sessions.last_delivered_seq`,
      // making the `cursors` table redundant. `reads` had no post-event-bus
      // writer — markRead was never called on the live path. Drop both plus
      // their indexes.
      db.run("DROP INDEX IF EXISTS idx_reads_session")
      db.run("DROP TABLE IF EXISTS cursors")
      db.run("DROP TABLE IF EXISTS reads")
    },
  },
  {
    version: 10,
    name: "event-classification",
    up(db) {
      // km-tribe.event-classification: tag every event with a delivery class
      // (push = eligible for session fanout, pull = inbox-only) and a
      // response_expected hint (yes / no / optional). Adds rooms primitives
      // (Matrix-shape) plus per-session inbox cursor / mode / snooze and a
      // dismissals audit table. See vendor/tribe/CHANGELOG.md 0.12.0.
      //
      // Fresh-install guard: openDatabase() runs migrations BEFORE the
      // CREATE TABLE messages block (line ~63). On fresh installs the
      // messages table doesn't exist yet, but the CREATE TABLE below
      // already includes every column this migration adds — so we skip.
      const tableExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get() as {
        name: string
      } | null
      if (!tableExists) return

      const messageCols = new Set(
        (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((r) => r.name),
      )
      if (!messageCols.has("response_expected")) {
        db.run("ALTER TABLE messages ADD COLUMN response_expected TEXT NOT NULL DEFAULT 'optional'")
      }
      if (!messageCols.has("delivery")) {
        db.run("ALTER TABLE messages ADD COLUMN delivery TEXT NOT NULL DEFAULT 'push'")
      }
      if (!messageCols.has("topic")) {
        db.run("ALTER TABLE messages ADD COLUMN topic TEXT")
      }
      if (!messageCols.has("room_id")) {
        db.run("ALTER TABLE messages ADD COLUMN room_id TEXT")
      }

      const sessionCols = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((r) => r.name),
      )
      if (!sessionCols.has("last_inbox_pull_seq")) {
        db.run("ALTER TABLE sessions ADD COLUMN last_inbox_pull_seq INTEGER NOT NULL DEFAULT 0")
      }
      if (!sessionCols.has("mode")) {
        db.run("ALTER TABLE sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'normal'")
      }
      if (!sessionCols.has("snooze_until")) {
        db.run("ALTER TABLE sessions ADD COLUMN snooze_until INTEGER")
      }
      if (!sessionCols.has("snooze_kinds")) {
        db.run("ALTER TABLE sessions ADD COLUMN snooze_kinds TEXT")
      }

      // New tables — guarded by IF NOT EXISTS so re-runs are safe and fresh
      // installs (which already have these from the CREATE TABLE block) skip.
      db.run(`CREATE TABLE IF NOT EXISTS rooms (
				id           TEXT PRIMARY KEY,
				project_id   TEXT,
				name         TEXT,
				created_at   INTEGER NOT NULL,
				creator_id   TEXT,
				metadata     TEXT
			)`)
      db.run(`CREATE TABLE IF NOT EXISTS room_members (
				room_id     TEXT NOT NULL,
				session_id  TEXT NOT NULL,
				joined_at   INTEGER NOT NULL,
				role        TEXT NOT NULL DEFAULT 'member',
				PRIMARY KEY (room_id, session_id)
			)`)
      db.run(`CREATE TABLE IF NOT EXISTS dismissals (
				session_id TEXT NOT NULL,
				message_id TEXT NOT NULL,
				reason     TEXT,
				ts         INTEGER NOT NULL,
				PRIMARY KEY (session_id, message_id)
			)`)

      // Backfill: synthesize one default room per project_id, populate
      // messages.room_id, and join every existing session to its project room.
      // Sessions / messages without a project_id share the singleton 'default'
      // room — keeps the schema invariant (every event scoped to a room) without
      // forcing a project_id on legacy rows.
      //
      // Note: only sessions carries project_id. messages joins via sender →
      // sessions.name. Earlier draft of this migration UNIONed a phantom
      // messages.project_id and crashed on every existing v9 install.
      const now = Date.now()
      const projectRows = db
        .prepare("SELECT DISTINCT COALESCE(project_id, 'default') AS pid FROM sessions")
        .all() as Array<{ pid: string }>
      const insertRoom = db.prepare(
        "INSERT OR IGNORE INTO rooms (id, project_id, name, created_at) VALUES ($id, $pid, $name, $now)",
      )
      for (const row of projectRows) {
        const roomId = `room:${row.pid}`
        insertRoom.run({ $id: roomId, $pid: row.pid === "default" ? null : row.pid, $name: row.pid, $now: now })
      }
      // Backfill messages.room_id where unset.
      db.run(`UPDATE messages SET room_id = 'room:' || COALESCE(
				(SELECT s.project_id FROM sessions s WHERE s.name = messages.sender),
				'default'
			) WHERE room_id IS NULL`)
      // Backfill room_members from existing sessions.
      db.run(`INSERT OR IGNORE INTO room_members (room_id, session_id, joined_at, role)
				SELECT 'room:' || COALESCE(project_id, 'default'), id, started_at, role FROM sessions`)
    },
  },
  {
    version: 11,
    name: "filter-collapse",
    up(db) {
      // km-tribe.filter-collapse: rename sessions.mode/snooze_until/snooze_kinds
      // → filter_mode/filter_until/filter_mute; drop messages.response_expected
      // (the hint is derived from kind + sender at delivery time); drop the
      // dismissals table outright. The unified tribe.filter tool replaces the
      // prior trio — see plugins/claude/CHANGELOG.md for the migration guide.
      //
      // Fresh-install guard: openDatabase() runs migrations BEFORE the CREATE TABLE
      // statements above, so on a fresh install the relevant tables don't yet exist
      // and we have nothing to migrate. (The CREATE TABLE statements already use the
      // post-v11 column names.)
      const hasSessions = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get() as {
        name: string
      } | null
      if (hasSessions) {
        const sessionCols = new Set(
          (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((r) => r.name),
        )
        if (sessionCols.has("mode") && !sessionCols.has("filter_mode")) {
          db.run("ALTER TABLE sessions RENAME COLUMN mode TO filter_mode")
        }
        if (sessionCols.has("snooze_until") && !sessionCols.has("filter_until")) {
          db.run("ALTER TABLE sessions RENAME COLUMN snooze_until TO filter_until")
        }
        if (sessionCols.has("snooze_kinds") && !sessionCols.has("filter_mute")) {
          db.run("ALTER TABLE sessions RENAME COLUMN snooze_kinds TO filter_mute")
        }
      }

      const hasMessages = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get() as {
        name: string
      } | null
      if (hasMessages) {
        const messageCols = new Set(
          (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((r) => r.name),
        )
        if (messageCols.has("response_expected")) {
          // Bun ships SQLite ≥3.45 (DROP COLUMN landed in 3.35), so the simple
          // ALTER works without the legacy table-rebuild dance.
          db.run("ALTER TABLE messages DROP COLUMN response_expected")
        }
      }

      // Dismissals: drop outright. The audit/classifier-training rationale was
      // never connected to anything that consumed the rows.
      db.run("DROP INDEX IF EXISTS idx_dismissals_session")
      db.run("DROP TABLE IF EXISTS dismissals")
    },
  },
  {
    version: 12,
    name: "session-delivery-mode",
    up(db) {
      // km-bearly.tribe-dm-delivery-gap: each session declares how it consumes
      // messages — `push` (channel fanout, default for stdio clients with a
      // notification reader) or `pull` (queued; drained via tribe.fetch).
      // The daemon's broadcast pipeline skips socket fanout for
      // pull-mode recipients so MCP-only clients (codex, etc.) don't lose DMs
      // to /dev/null.
      const hasSessions = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get() as {
        name: string
      } | null
      if (hasSessions) {
        const cols = new Set(
          (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((r) => r.name),
        )
        if (!cols.has("delivery")) {
          db.run("ALTER TABLE sessions ADD COLUMN delivery TEXT NOT NULL DEFAULT 'push'")
        }
      }
    },
  },
  {
    version: 13,
    name: "topic-and-filter-mute",
    up(db) {
      const hasMessages = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get() as {
        name: string
      } | null
      if (hasMessages) {
        db.run("DROP INDEX IF EXISTS idx_messages_plugin_kind_ts")
        const messageCols = new Set(
          (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((r) => r.name),
        )
        if (messageCols.has("plugin_kind") && !messageCols.has("topic")) {
          db.run("ALTER TABLE messages RENAME COLUMN plugin_kind TO topic")
        } else if (!messageCols.has("topic")) {
          db.run("ALTER TABLE messages ADD COLUMN topic TEXT")
        } else if (messageCols.has("plugin_kind")) {
          db.run("UPDATE messages SET topic = plugin_kind WHERE topic IS NULL AND plugin_kind IS NOT NULL")
          db.run("ALTER TABLE messages DROP COLUMN plugin_kind")
        }
        db.run("CREATE INDEX IF NOT EXISTS idx_messages_topic_ts ON messages(topic, ts)")
      }

      const hasSessions = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get() as {
        name: string
      } | null
      if (hasSessions) {
        const sessionCols = new Set(
          (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((r) => r.name),
        )
        if (sessionCols.has("filter_kinds") && !sessionCols.has("filter_mute")) {
          db.run("ALTER TABLE sessions RENAME COLUMN filter_kinds TO filter_mute")
        } else if (!sessionCols.has("filter_mute")) {
          db.run("ALTER TABLE sessions ADD COLUMN filter_mute TEXT")
        } else if (sessionCols.has("filter_kinds")) {
          db.run(
            "UPDATE sessions SET filter_mute = filter_kinds WHERE filter_mute IS NULL AND filter_kinds IS NOT NULL",
          )
          db.run("ALTER TABLE sessions DROP COLUMN filter_kinds")
        }
      }
    },
  },
  {
    version: 14,
    name: "message-archive",
    up(db) {
      db.run(`CREATE TABLE IF NOT EXISTS messages_archive (
				seq         INTEGER NOT NULL,
				id          TEXT PRIMARY KEY,
				type        TEXT NOT NULL,
				sender      TEXT NOT NULL,
				recipient   TEXT NOT NULL,
				kind        TEXT NOT NULL DEFAULT 'direct',
				content     TEXT NOT NULL,
				bead_id     TEXT,
				ref         TEXT,
				ts          INTEGER NOT NULL,
				delivery    TEXT NOT NULL DEFAULT 'push',
				topic       TEXT,
				room_id     TEXT,
				archived_at INTEGER NOT NULL
			)`)
      db.run("CREATE INDEX IF NOT EXISTS idx_messages_archive_ts ON messages_archive(ts)")
      db.run("CREATE INDEX IF NOT EXISTS idx_messages_archive_seq ON messages_archive(seq)")
    },
  },
  {
    version: 15,
    name: "session-account-provider",
    up(db) {
      // @km/infra/15641 Phase 1 — per-session account/provider label.
      // ag (the source of truth for account/quota) sets TRIBE_ACCOUNT +
      // TRIBE_PROVIDER env vars when launching backends; the tribe
      // adapter forwards them in registration. Tribe stays uncoupled
      // from quota logic — it just stores the label so members listing
      // can answer "which account is each session on?".
      const hasSessions = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get() as {
        name: string
      } | null
      if (!hasSessions) return
      const cols = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((r) => r.name),
      )
      if (!cols.has("account")) db.run("ALTER TABLE sessions ADD COLUMN account TEXT")
      if (!cols.has("provider")) db.run("ALTER TABLE sessions ADD COLUMN provider TEXT")
    },
  },
  {
    version: 16,
    name: "ball-tracker-request-reply",
    up(db) {
      // @km/tribe/message-ball-tracker — add `request` + `reply` columns to
      // messages + messages_archive so the daemon can track "who has the
      // ball" on tracked requests. Plus pending_request table holds one row
      // per (request_id, recipient) for fanout semantics (1:1, multi-target,
      // broadcast). See bead body for full design.
      const hasMessages = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get() as {
        name: string
      } | null
      if (hasMessages) {
        const msgCols = new Set(
          (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((r) => r.name),
        )
        if (!msgCols.has("request")) db.run("ALTER TABLE messages ADD COLUMN request TEXT")
        if (!msgCols.has("reply")) db.run("ALTER TABLE messages ADD COLUMN reply TEXT")
      }
      const hasArchive = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages_archive'")
        .get() as { name: string } | null
      if (hasArchive) {
        const archCols = new Set(
          (db.prepare("PRAGMA table_info(messages_archive)").all() as Array<{ name: string }>).map((r) => r.name),
        )
        if (!archCols.has("request")) db.run("ALTER TABLE messages_archive ADD COLUMN request TEXT")
        if (!archCols.has("reply")) db.run("ALTER TABLE messages_archive ADD COLUMN reply TEXT")
      }
      db.run(`CREATE TABLE IF NOT EXISTS pending_request (
				request_id TEXT NOT NULL,
				recipient  TEXT NOT NULL,
				sender     TEXT NOT NULL,
				opened_at  INTEGER NOT NULL,
				message_id TEXT NOT NULL,
				fanout     TEXT NOT NULL DEFAULT 'first',
				PRIMARY KEY (request_id, recipient)
			)`)
      db.run("CREATE INDEX IF NOT EXISTS idx_pending_recipient ON pending_request(recipient)")
      db.run("CREATE INDEX IF NOT EXISTS idx_pending_sender ON pending_request(sender)")
    },
  },
  {
    version: 17,
    name: "add-messages-summary",
    up(db) {
      // llm-authored-tribe-summary-persistence (20316 #3): persist an authored
      // one-line summary alongside each message so the channel UI can show the
      // sender's own one-liner by default instead of a render-time heuristic.
      // Existing databases get a nullable column; fresh installs already have it
      // from the CREATE TABLE blocks above. Idempotent — introspect before ALTER.
      for (const table of ["messages", "messages_archive"]) {
        const exists = db
          .prepare(assertSingleStatement(`SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`))
          .get() as {
          name: string
        } | null
        if (!exists) continue
        const cols = new Set(
          (db.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as Array<{ name: string }>).map(
            (r) => r.name,
          ),
        )
        if (!cols.has("summary")) db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN summary TEXT`))
      }
    },
  },
  {
    version: 18,
    name: "mailbox-cursors",
    up(db) {
      // 19442 undead reframe — recipient-keyed durable actionable cursor. The
      // CREATE TABLE in openDatabase covers fresh installs; existing databases
      // get the table here. No backfill: a missing row reads as cursor 0, and
      // the first acknowledging fetch for each mailbox writes the real value.
      db.run(`CREATE TABLE IF NOT EXISTS mailbox_cursors (
				recipient           TEXT PRIMARY KEY,
				last_actionable_seq INTEGER NOT NULL DEFAULT 0,
				updated_at          INTEGER NOT NULL
			)`)
    },
  },
  {
    version: 19,
    name: "session-launch-identity",
    up(db) {
      const cols = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!cols.has("launch_id")) db.run("ALTER TABLE sessions ADD COLUMN launch_id TEXT")
      if (!cols.has("launch_parent_pid")) db.run("ALTER TABLE sessions ADD COLUMN launch_parent_pid INTEGER")
      db.run("CREATE INDEX IF NOT EXISTS idx_sessions_launch_identity ON sessions(name, launch_id, launch_parent_pid)")
    },
  },
  {
    version: 20,
    name: "pending-request-expiry",
    up(db) {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pending_request'")
        .get() as { name: string } | null
      if (!table) return
      const cols = new Set(
        (db.prepare("PRAGMA table_info(pending_request)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!cols.has("expires_at")) db.run("ALTER TABLE pending_request ADD COLUMN expires_at INTEGER")
      db.run("CREATE INDEX IF NOT EXISTS idx_pending_expiry ON pending_request(expires_at)")
    },
  },
  {
    version: 21,
    name: "launch-renames",
    up(db) {
      // 21454 — persisted runtime-rename authority keyed by launch identity.
      // The CREATE TABLE in openDatabase covers fresh installs; existing
      // databases get the table here. No backfill: a missing row reads as
      // "no runtime rename ever happened for this launch".
      db.run(`CREATE TABLE IF NOT EXISTS launch_renames (
				launch_id         TEXT NOT NULL,
				launch_parent_pid INTEGER NOT NULL,
				name              TEXT NOT NULL,
				renamed_at        INTEGER NOT NULL,
				PRIMARY KEY (launch_id, launch_parent_pid)
      )`)
    },
  },
  {
    version: 22,
    name: "mailbox-attention-read-receipts",
    up(db) {
      // Versioned fixtures and repaired databases may truthfully carry a
      // later schema stamp while lacking this independent table. Recreate the
      // v18 substrate before extending it so the receipt migration remains
      // idempotent across partial-but-supported upgrade shapes.
      db.run(`CREATE TABLE IF NOT EXISTS mailbox_cursors (
			recipient           TEXT PRIMARY KEY,
			last_actionable_seq INTEGER NOT NULL DEFAULT 0,
			updated_at          INTEGER NOT NULL,
			last_attention_read_at INTEGER
		)`)
      const cols = new Set(
        (db.prepare("PRAGMA table_info(mailbox_cursors)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!cols.has("last_attention_read_at")) {
        db.run("ALTER TABLE mailbox_cursors ADD COLUMN last_attention_read_at INTEGER")
      }
    },
  },
  {
    version: 23,
    name: "durable-message-sequence",
    up(db) {
      // Delivery and mailbox cursors use messages.rowid as their monotonic
      // sequence. SQLite may reuse an implicit rowid after retention empties a
      // table, which can strand fresh mail below a retained cursor. Rebuild
      // existing journals with an explicit AUTOINCREMENT `rowid` INTEGER
      // PRIMARY KEY. Naming the alias `rowid` preserves every existing cursor
      // query while sqlite_sequence prevents reuse; external payload queries
      // continue to list their public columns explicitly.
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get() as {
        name: string
      } | null
      if (!table) return

      const columns = new Set(
        (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (columns.has("rowid")) return

      // The hot journal may already be empty when this migration runs. Recover
      // its former sequence ceiling from every durable cursor/archive that can
      // outlive retention; otherwise AUTOINCREMENT would restart at 1 and new
      // mail could remain forever below a retained consumer cursor.
      const durableHighWater = Math.max(
        optionalCursorMax(db, "messages_archive", "seq"),
        optionalCursorMax(db, "sessions", "last_delivered_seq"),
        optionalCursorMax(db, "sessions", "last_inbox_pull_seq"),
        optionalCursorMax(db, "mailbox_cursors", "last_actionable_seq"),
      )

      // openDatabase owns the transaction for this rebuild and its version stamp.
      db.run(`CREATE TABLE messages_v22 (
			rowid      INTEGER PRIMARY KEY AUTOINCREMENT,
			id         TEXT NOT NULL UNIQUE,
			type       TEXT NOT NULL,
			sender     TEXT NOT NULL,
			recipient  TEXT NOT NULL,
			kind       TEXT NOT NULL DEFAULT 'direct',
			content    TEXT NOT NULL,
			bead_id    TEXT,
			ref        TEXT,
			ts         INTEGER NOT NULL,
			delivery   TEXT NOT NULL DEFAULT 'push',
			topic      TEXT,
			room_id    TEXT,
			request    TEXT,
			reply      TEXT,
			summary    TEXT
		)`)
      db.run(`INSERT INTO messages_v22 (
			rowid, id, type, sender, recipient, kind, content, bead_id, ref, ts,
			delivery, topic, room_id, request, reply, summary
		)
		SELECT
			rowid, id, type, sender, recipient, kind, content, bead_id, ref, ts,
			delivery, topic, room_id, request, reply, summary
        FROM messages
        ORDER BY rowid`)
      db.run("DROP TABLE messages")
      db.run("ALTER TABLE messages_v22 RENAME TO messages")
      const currentSequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'messages'").get() as {
        seq: number
      } | null
      if (durableHighWater > (currentSequence?.seq ?? 0)) {
        if (currentSequence === null) {
          db.run("INSERT INTO sqlite_sequence (name, seq) VALUES ('messages', $seq)", {
            $seq: durableHighWater,
          } as never)
        } else {
          db.run("UPDATE sqlite_sequence SET seq = $seq WHERE name = 'messages'", {
            $seq: durableHighWater,
          } as never)
        }
      }
    },
  },
  {
    version: 23,
    name: "turn-start-receipts",
    up(db) {
      db.run(`CREATE TABLE IF NOT EXISTS turn_start_receipts (
			receipt_seq           INTEGER PRIMARY KEY AUTOINCREMENT,
			session               TEXT NOT NULL,
			launch_id             TEXT NOT NULL,
			launch_parent_pid     INTEGER NOT NULL,
			controller_session_id TEXT NOT NULL,
			provider_session_id   TEXT NOT NULL,
			provider_turn_id      TEXT NOT NULL,
			started_at            INTEGER NOT NULL,
			received_at           INTEGER NOT NULL,
			UNIQUE (launch_id, launch_parent_pid, provider_session_id, provider_turn_id)
      )`)
    },
  },
  {
    version: 24,
    name: "response-attention-classification",
    up(db) {
      // Existing responses predate the surfaced-attention contract and may
      // number in the hundreds above an old actionable cursor. Preserve them
      // as ambient history rather than replaying that backlog on upgrade;
      // every response inserted after this migration is classified atomically
      // by insertMessage below.
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get() as {
        name: string
      } | null
      if (!table) return
      const columns = new Set(
        (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!columns.has("attention_required")) {
        db.run("ALTER TABLE messages ADD COLUMN attention_required INTEGER NOT NULL DEFAULT 0")
      }
    },
  },
  {
    version: 25,
    name: "validated-reply-correlation",
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const exists = db
          .prepare(assertSingleStatement(`SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`))
          .get() as {
          name: string
        } | null
        if (!exists) continue
        const columns = new Set(
          (db.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        )
        if (!columns.has("correlated_reply_requester")) {
          db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN correlated_reply_requester TEXT`))
        }
      }
    },
  },
  {
    version: 26,
    name: "pending-request-kind",
    up(db) {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pending_request'")
        .get() as { name: string } | null
      if (!table) return
      const columns = new Set(
        (db.prepare("PRAGMA table_info(pending_request)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      // Existing rows cannot be classified safely from their id spelling:
      // ordinary production requests already use three colon-separated parts.
      // Preserve them as closable requests. A live incident's next assertion
      // promotes its existing row through openIncidentRequest below.
      if (!columns.has("request_kind")) {
        db.run(
          "ALTER TABLE pending_request ADD COLUMN request_kind TEXT NOT NULL DEFAULT 'request' CHECK (request_kind IN ('request', 'incident'))",
        )
      }
    },
  },
  {
    version: 27,
    name: "message-provenance",
    /**
     * A message row named its sender and nothing else — `sender` is a
     * self-reported NAME, so no row could be traced to the process that wrote
     * it. Identifying one noisy emitter meant reading source headers and a
     * process listing by hand. `session_id` is stamped at insert from the
     * daemon's own connection context (never caller-asserted), and `sessions`
     * carries pid / cwd / launch_id, so one join answers "what wrote this".
     *
     * `attention_required` is added to the ARCHIVE half here as a bug fix:
     * migration v24 added it to `messages` only, and `archiveExpiredMessages`
     * uses an explicit column list — so every message's attention
     * classification was silently dropped on archival, with no error. A new
     * column would have inherited exactly that fate.
     */
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const exists = db
          .prepare(assertSingleStatement(`SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`))
          .get() as {
          name: string
        } | null
        if (!exists) continue
        const columns = new Set(
          (db.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        )
        if (!columns.has("session_id")) db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN session_id TEXT`))
        if (table === "messages_archive" && !columns.has("attention_required")) {
          db.run("ALTER TABLE messages_archive ADD COLUMN attention_required INTEGER NOT NULL DEFAULT 0")
        }
      }
    },
  },
  {
    version: 28,
    name: "session-self-mailbox-authority",
    up(db) {
      const columns = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!columns.has("mailbox_authority_hash")) {
        db.run("ALTER TABLE sessions ADD COLUMN mailbox_authority_hash TEXT")
      }
      db.run(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_mailbox_authority ON sessions(mailbox_authority_hash) WHERE mailbox_authority_hash IS NOT NULL",
      )
    },
  },
  {
    version: 29,
    name: "mailbox-prunes",
    up(db) {
      // 21757 — retention's per-recipient prune notice (see the top-of-file
      // CREATE for the contract). Version 23 appears twice above (:954 and
      // :1038, a pre-existing defect recorded on the bead); this entry is 29
      // so it sorts after every applied version on a live database.
      db.run(`CREATE TABLE IF NOT EXISTS mailbox_prunes (
			recipient      TEXT PRIMARY KEY,
			pruned_count   INTEGER NOT NULL,
			pruned_before  INTEGER NOT NULL,
			recorded_at    INTEGER NOT NULL
      )`)
    },
  },
  {
    version: 30,
    name: "service-principal-class",
    up(db) {
      const columns = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!columns.has("principal_class")) {
        db.run("ALTER TABLE sessions ADD COLUMN principal_class TEXT NOT NULL DEFAULT 'agent'")
      }
    },
  },
  {
    version: 31,
    name: "session-adapter-exit-record",
    up(db) {
      // G9 P0 row 7 — where the plugin supervisor appends this launch's
      // adapter exits, registered by its adapter so tribe members can name
      // the file after the adapter is gone.
      const columns = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!columns.has("adapter_exit_record")) db.run("ALTER TABLE sessions ADD COLUMN adapter_exit_record TEXT")
    },
  },
  {
    version: 32,
    name: "session-identity-sid",
    up(db) {
      // 25074 3b — the sid of the identity token the daemon's verifier accepted at register; NULL for a session
      // served on its bearer or its claimed name. Its presence is what ranks a session "verified".
      const columns = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!columns.has("identity_sid")) db.run("ALTER TABLE sessions ADD COLUMN identity_sid TEXT")
    },
  },
  {
    version: 33,
    name: "session-verified-id-token",
    up(db) {
      // 25074 3c — the token a verified session registered with, so a later bearer registration for the same name
      // can ask whether that holder's instance is still live (by re-verifying it) before it displaces the holder.
      const columns = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!columns.has("verified_id_token")) db.run("ALTER TABLE sessions ADD COLUMN verified_id_token TEXT")
    },
  },
  {
    version: 34,
    name: "session-identity-gen",
    up(db) {
      // 25074 3c-2a — the instance generation a verified session registered at, so the takeover fence can tell the
      // same instance (fan-in), a successor (takeover) and a stale one (refused) apart.
      const columns = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!columns.has("identity_gen")) db.run("ALTER TABLE sessions ADD COLUMN identity_gen INTEGER")
    },
  },
  {
    version: 35,
    name: "session-launch-parent-start-time",
    up(db) {
      // 24604 (a) — the launch parent's start time beside its pid, so registration can tell a live durable launch
      // from a reused pid before it replaces the row (@cto cdb79aad). A row without one compares by pid only.
      const columns = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!columns.has("launch_parent_start_time")) {
        db.run("ALTER TABLE sessions ADD COLUMN launch_parent_start_time TEXT")
      }
    },
  },
  {
    version: 36,
    name: "message-wakes-owner",
    /**
     * 25662 P3 3 (@cto 66284cb6): "this row was an incident edge when inserted" is a fact about the message, fixed at
     * insert, so a wait that scans past its cursor after a CLI reconnect sees the same edge the live insert path saw.
     * The archive half carries it too, so an archived edge stays an edge (the v27 attention_required lesson). Rows
     * written before this version read 0: an incident opened before the bump does not wake, and it is already in
     * pending_balls.
     */
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const exists = db
          .prepare(assertSingleStatement(`SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`))
          .get() as {
          name: string
        } | null
        if (!exists) continue
        const columns = new Set(
          (db.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        )
        if (!columns.has("wakes_owner")) {
          db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN wakes_owner INTEGER NOT NULL DEFAULT 0`))
        }
      }
    },
  },
  {
    version: 37,
    name: "message-sender-authority",
    /**
     * 25074 3d-1a (@cto 2bfc1935 Q0): every envelope carries its sender's authority, so a claimed session's message
     * never reads like a verified seat's. It is a fact about the message fixed at insert, and the archive half
     * carries it - unlike `wakes_owner`, which is NOT fixed at insert: settling an incident ball clears it on the
     * edges already written for that identity (29289, `retireIncidentWakeFlags` below). Every row already here
     * predates it and reads 'unrecorded', stamped before any insert of this version, so NULL means the daemon's own
     * voice and nothing else (@cto a534d184).
     */
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const exists = db
          .prepare(assertSingleStatement(`SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`))
          .get() as {
          name: string
        } | null
        if (!exists) continue
        const columns = new Set(
          (db.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        )
        if (!columns.has("sender_authority")) {
          db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN sender_authority TEXT`))
        }
        // One pass over 705k live rows measured 1.2 s (2026-09-25), once, at the daemon's hand restart.
        db.run(
          assertSingleStatement(`UPDATE ${table} SET sender_authority = 'unrecorded' WHERE sender_authority IS NULL`),
        )
      }
    },
  },
  {
    version: 38,
    name: "message-incident-identity",
    /** Incident identity is fixed at insertion, including repeats and clears.
     * Only legacy waking edges establish that identity; other old rows remain unknown. */
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const exists = db
          .prepare(assertSingleStatement(`SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`))
          .get() as {
          name: string
        } | null
        if (!exists) continue
        const columns = new Set(
          (db.prepare(assertSingleStatement(`PRAGMA table_info(${table})`)).all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        )
        if (!columns.has("is_incident")) {
          db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN is_incident INTEGER NOT NULL DEFAULT 0`))
        }
        db.run(assertSingleStatement(`UPDATE ${table} SET is_incident = 1 WHERE wakes_owner = 1`))
      }
    },
  },
  {
    version: 39,
    name: "message-request-key-index",
    /**
     * 24284 (@cto ruling 2026-10-03): the health response-latency projection joins each in-window
     * response to the request it answers via `reply = request` — once against `messages` and once
     * against `messages_archive`, the two halves combined with UNION ALL. No index led with
     * `request`, so the request side of that join was a scan of the whole journal: 470,867 page
     * reads (~1.9 GB) for ONE tribe.health call with zero connected sessions, on a daemon that
     * serializes every RPC behind it.
     *
     * Partial because only request-bearing rows can be the request half. Both tables are required;
     * covering only `messages` would leave the archived half a full scan. Idempotent, and a
     * failure throws out of openDatabase before the version is stamped, so a half-indexed database
     * is never recorded as migrated.
     */
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const exists = db
          .prepare(assertSingleStatement(`SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`))
          .get() as {
          name: string
        } | null
        if (!exists) continue
        db.run(
          assertSingleStatement(
            `CREATE INDEX IF NOT EXISTS idx_${table}_request ON ${table}(request) WHERE request IS NOT NULL`,
          ),
        )
      }
    },
  },
  {
    version: 40,
    name: "health-growth-and-sender-ts-indexes",
    /**
     * 27882: the health projection's database half reads the store on every
     * tribe.health call. Its 7d growth window filters `messages_archive` by
     * `archived_at` and its per-session last-message probe ordered by `ts`
     * after a `sender` seek — neither had a supporting index, so one health call
     * read ~1.65 GB: two full scans of the 872k-row archive (~530 MiB each) plus
     * ~31 MiB per live session, and the per-session inbox-lag probe walked the
     * whole archive again. Idempotent, and a failure throws out of openDatabase
     * before the version is stamped.
     */
    up(db) {
      // Legacy and partial databases may predate one of the journals OR a
      // column an index names: a `messages_archive` created before v14 has no
      // `archived_at` (v14's CREATE TABLE IF NOT EXISTS never back-fills it),
      // so guard each entry on its own columns, not only the table.
      const wanted: ReadonlyArray<readonly [string, readonly string[], string]> = [
        [
          "messages_archive",
          ["archived_at"],
          "CREATE INDEX IF NOT EXISTS idx_messages_archive_archived_at ON messages_archive(archived_at)",
        ],
        [
          "messages",
          ["sender", "ts"],
          "CREATE INDEX IF NOT EXISTS idx_messages_sender_ts ON messages(sender, ts DESC)",
        ],
        [
          "messages_archive",
          ["recipient", "seq", "kind", "type", "attention_required"],
          `CREATE INDEX IF NOT EXISTS idx_messages_archive_attention ON messages_archive(recipient, seq) WHERE kind = 'direct' AND ${ATTENTION_PREDICATE_SQL}`,
        ],
      ]
      for (const [table, columns, statement] of wanted) {
        const present = tableColumnNames(db, table)
        if (!columns.every((column) => present.has(column))) continue
        db.run(assertSingleStatement(statement))
      }
    },
  },
  {
    version: 41,
    name: "opaque-incident-observation-data",
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const columns = tableColumnNames(db, table)
        // Fresh stores declare the column below; historical stores upgrade both journals atomically.
        if (columns.size > 0 && !columns.has("incident_data")) {
          db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN incident_data TEXT`))
        }
      }
    },
  },
  {
    version: 42,
    name: "health-response-latency-covering-indexes",
    /**
     * 33643: the health response-latency projection seeks `ts` (responses) and `request` (requests) and then read
     * each row whole, because `reply`, `ts` and `type` sit after `content`: every in-window response and every
     * matched request walked its content's overflow chain, 73 MB per tribe.health call on the 1.7 GB live store.
     * These partial indexes carry every column it reads. Idempotent (IF NOT EXISTS), guarded on each table's own
     * columns as v40 is, and a failure throws out of openDatabase before the version is stamped, so a database killed
     * halfway reruns the remainder.
     */
    up(db) {
      const wanted: ReadonlyArray<readonly [string, readonly string[], string]> = [
        [
          "messages",
          ["ts", "reply", "sender"],
          "CREATE INDEX IF NOT EXISTS idx_messages_reply_cover ON messages(ts, reply, sender) WHERE reply IS NOT NULL",
        ],
        [
          "messages_archive",
          ["ts", "reply", "sender"],
          "CREATE INDEX IF NOT EXISTS idx_messages_archive_reply_cover ON messages_archive(ts, reply, sender) WHERE reply IS NOT NULL",
        ],
        [
          "messages",
          ["request", "ts", "type"],
          "CREATE INDEX IF NOT EXISTS idx_messages_request_cover ON messages(request, ts, type) WHERE request IS NOT NULL",
        ],
        [
          "messages_archive",
          ["request", "ts", "type"],
          "CREATE INDEX IF NOT EXISTS idx_messages_archive_request_cover ON messages_archive(request, ts, type) WHERE request IS NOT NULL",
        ],
      ]
      for (const [table, columns, statement] of wanted) {
        const present = tableColumnNames(db, table)
        if (!columns.every((column) => present.has(column))) continue
        db.run(assertSingleStatement(statement))
      }
    },
  },
  {
    version: 43,
    name: "archive-inbox-lag-covering-index",
    up(db) {
      const present = tableColumnNames(db, "messages_archive")
      if (["recipient", "seq", "kind", "sender", "ts"].every((column) => present.has(column))) {
        db.run(
          "CREATE INDEX IF NOT EXISTS idx_messages_archive_inbox_lag ON messages_archive(recipient, seq, kind, sender, ts) WHERE kind IN ('direct', 'broadcast')",
        )
      }
    },
  },
  {
    version: 44,
    name: "incident-request-index",
    /**
     * 34009: `responseLatencyProjection` excludes request/response pairs whose request is an incident edge, because an
     * alarm's lifetime is not an answer latency and counting the two together produced a p95 of days that no fleet
     * change could lower. The exclusion tests each pair against the incident population; without this index that
     * test reads the request row whole (`content` precedes `is_incident`). Guarded on each table's own columns, as
     * v42 is, and idempotent, so a database killed halfway reruns the remainder.
     */
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const present = tableColumnNames(db, table)
        if (!["request", "is_incident"].every((column) => present.has(column))) continue
        db.run(
          assertSingleStatement(
            `CREATE INDEX IF NOT EXISTS idx_${table === "messages" ? "messages" : "messages_archive"}_incident_request` +
              ` ON ${table}(request) WHERE is_incident = 1 AND request IS NOT NULL`,
          ),
        )
      }
    },
  },
  {
    version: 45,
    name: "owed-fold-seek-indexes",
    /**
     * 33650: `pending --expired --owed` folded every ball outcome fact and every reply in the store on the daemon's
     * one thread (13 s on the live store, past the 10 s client limit, and every other caller waited behind it). The
     * owed view only needs its live obligations' generations: these indexes seek outcome facts by payload request_id
     * and replies by the id they answer. Building them reads each table once at upgrade. Rollback is the old consumer
     * code first, with these indexes left in place (an older daemon ignores them); the new statements name them with
     * INDEXED BY, so dropping them before that fails every owed read at prepare. Remove them only through this
     * migration procedure, never by hand. Idempotent and guarded on each table's own columns, as v44 is.
     */
    up(db) {
      for (const table of ["messages", "messages_archive"] as const) {
        const present = tableColumnNames(db, table)
        if (["kind", "type", "content", "ts"].every((column) => present.has(column))) {
          db.run(assertSingleStatement(ballFactRequestIndexSql(table)))
        }
        if (["kind", "reply", "sender"].every((column) => present.has(column))) {
          db.run(assertSingleStatement(directReplyIndexSql(table)))
        }
      }
    },
  },
  {
    version: 46,
    name: "solicitation-kind",
    /**
     * #34150: pending_request gains the 'solicitation' kind. SQLite cannot
     * widen a CHECK in place, so the table is rebuilt with its rows copied;
     * the surrounding schema block recreates the pending indexes on every
     * open. solicitation_meta carries the non-ball lifecycle state.
     */
    up(db) {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pending_request'")
        .get() as { name: string } | null
      if (table) {
        const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='pending_request'").get() as {
          sql: string
        }
        if (!sql.sql.includes("'solicitation'")) {
          db.run(`CREATE TABLE pending_request_solicitation (
						request_id TEXT NOT NULL,
						recipient  TEXT NOT NULL,
						sender     TEXT NOT NULL,
						opened_at  INTEGER NOT NULL,
						expires_at INTEGER,
						message_id TEXT NOT NULL,
						fanout     TEXT NOT NULL DEFAULT 'first',
						request_kind TEXT NOT NULL DEFAULT 'request' CHECK (request_kind IN ('request', 'incident', 'solicitation')),
						PRIMARY KEY (request_id, recipient)
					)`)
          db.run(
            "INSERT INTO pending_request_solicitation (request_id, recipient, sender, opened_at, expires_at, message_id, fanout, request_kind) SELECT request_id, recipient, sender, opened_at, expires_at, message_id, fanout, request_kind FROM pending_request",
          )
          db.run("DROP TABLE pending_request")
          db.run("ALTER TABLE pending_request_solicitation RENAME TO pending_request")
        }
      }
      db.run(`CREATE TABLE IF NOT EXISTS solicitation_meta (
				request_id TEXT PRIMARY KEY,
				sender     TEXT NOT NULL,
				message_id TEXT NOT NULL,
				owners     TEXT NOT NULL,
				declined   TEXT NOT NULL DEFAULT '[]',
				claimed_by TEXT,
				epoch      INTEGER NOT NULL DEFAULT 1
			)`)
    },
  },
  {
    version: 47,
    name: "session-participant-grant",
    /**
     * #30968 F4b: a participant row records the verifier's last verdict on its grant, written at every protected
     * call — JSON `{state: active|revoked|expired|unavailable, checked_at, exp?, reason?}`. One nullable column, NULL
     * on every agent and service row; no existing column carries a verdict and its time.
     */
    up(db) {
      const columns = new Set(
        (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((row) => row.name),
      )
      if (!columns.has("participant_grant")) db.run("ALTER TABLE sessions ADD COLUMN participant_grant TEXT")
    },
  },
  {
    version: 48,
    name: "turn-end-receipts",
    /** #38555 slice 2: a launch's newest turn-end receipt, one of the acts acted-after.ts reads. */
    up(db) {
      db.run(assertSingleStatement(`CREATE TABLE IF NOT EXISTS ${TURN_END_RECEIPTS_TABLE_SQL}`))
    },
  },
  {
    version: 49,
    name: "message-reads",
    /** #38555 slice 3 (@cto 8c2f07eb): per-(recipient, message_id) read marks from receipt-bearing id-fetches. */
    up(db) {
      db.run(assertSingleStatement(`CREATE TABLE IF NOT EXISTS ${MESSAGE_READS_TABLE_SQL}`))
      db.run(assertSingleStatement(MESSAGE_READS_MESSAGE_ID_INDEX_SQL))
    },
  },
  {
    version: 50,
    name: "incident-via",
    /**
     * #38898 (@cto 73deda0b): an incident the host policy granted through an actor other than its emitter (a service
     * that runs the emitter as its child) records that actor, so the journal never claims the emitter authenticated
     * itself. Nullable: every earlier row and every direct grant carries NULL.
     */
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const columns = tableColumnNames(db, table)
        // Fresh stores declare the column above; historical stores upgrade both journals in the same migration.
        if (columns.size > 0 && !columns.has("incident_via")) {
          db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN incident_via TEXT`))
        }
      }
    },
  },
  {
    version: 51,
    name: "message-alarm",
    /**
     * #41313 (@cto e4d5208c): a page's alarm identity, `{key, generation}` as JSON, so a ball whose alarm cleared before
     * any ledger write can still be named and closed. Nullable: every other row carries NULL.
     */
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const columns = tableColumnNames(db, table)
        if (columns.size > 0 && !columns.has("alarm")) {
          db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN alarm TEXT`))
        }
      }
    },
  },
  {
    version: 52,
    name: "session-last-delivered-at",
    /**
     * #42902 (@cto 6f4b2451, 1b1cefda): when the daemon last wrote a row to this seat's live transport, on its own
     * clock. `last_delivered_ts` is the newest delivered row's SEND time, so it cannot say whether a turn boundary
     * came after the write. Nullable: a session not delivered to since the column existed has no delivery time.
     */
    up(db) {
      const columns = tableColumnNames(db, "sessions")
      if (columns.size > 0 && !columns.has("last_delivered_at")) {
        db.run(assertSingleStatement("ALTER TABLE sessions ADD COLUMN last_delivered_at INTEGER"))
      }
    },
  },
  {
    version: 53,
    name: "session-acted-through-seq",
    /**
     * #42902 (@cto 3ee51b01): the highest delivered seq a turn end is known to have come after. Set at the turn-end
     * receipt and never lowered, so a later delivery cannot make an own reply the seat already acted on unread again.
     * Nullable: NULL means no turn end has retired anything yet.
     */
    up(db) {
      const columns = tableColumnNames(db, "sessions")
      if (columns.size > 0 && !columns.has("acted_through_seq")) {
        db.run(assertSingleStatement("ALTER TABLE sessions ADD COLUMN acted_through_seq INTEGER"))
      }
    },
  },
  {
    version: 54,
    name: "message-delivered-at",
    /**
     * #43321 (@cto ca910efd item 2): when the socket wrote this direct row WITH its body to its recipient, on the
     * daemon's clock. Per row, where `sessions.last_delivered_seq` is only a high-water mark: a focus-skipped row and
     * the bodyless catch-up on attach sit under that mark but never set this. NULL means never written with a body.
     */
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const columns = tableColumnNames(db, table)
        if (columns.size > 0 && !columns.has("delivered_at")) {
          db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN delivered_at INTEGER`))
        }
      }
    },
  },
  {
    version: 55,
    name: "answer-ref-read-indexes",
    /**
     * #43321 re-land (@cto tribe-sidecar-go, 2026-12-09): the 23:13 head shipped as migration 54, then was reverted, so a
     * live db can record 54 with or without delivered_at. Add it again only where it is missing, and index the ref-answer
     * read probe on both tables so it never scans messages_archive (stop-the-line 23:18). Every step is idempotent.
     */
    up(db) {
      for (const table of ["messages", "messages_archive"]) {
        const columns = tableColumnNames(db, table)
        if (columns.size === 0) continue
        if (!columns.has("delivered_at")) {
          db.run(assertSingleStatement(`ALTER TABLE ${table} ADD COLUMN delivered_at INTEGER`))
        }
        db.run(
          assertSingleStatement(
            `CREATE INDEX IF NOT EXISTS idx_${table}_answer_ref_read ON ${table}(sender, recipient, ref) WHERE ${ANSWER_REF_READ_WHERE_SQL}`,
          ),
        )
      }
    },
  },
  {
    version: 56,
    name: "send-directory-and-inbox-cursor-indexes",
    /** #43449: each send read about 18 MB and each fetch about 10 MB on the live db; these two indexes bound both. */
    up(db) {
      if (tableColumnNames(db, "messages").size === 0) return
      db.run("CREATE INDEX IF NOT EXISTS idx_messages_ts_sender ON messages(ts, sender)")
      db.run("CREATE INDEX IF NOT EXISTS idx_messages_recipient_seq ON messages(recipient)")
    },
  },
  {
    version: 57,
    name: "launch-renames-converge",
    /** #43635 (@cto d1742978): sessions.name is the one label, so the second store converges once and goes. */
    up(db) {
      for (const line of convergeLaunchRenames(db)) {
        // A store that never had launch_renames (or already folded it) has nothing to fold, and a no-op is not a
        // warning: warning on it failed every legacy-schema test under the root console guard. Only a line naming an
        // applied, kept or dropped rename is said out loud (#43676).
        if (line === LAUNCH_RENAMES_ALREADY_GONE) continue
        console.warn(`tribe:database: ${line}`)
      }
    },
  },
  {
    version: 58,
    name: "session-shows-text",
    /**
     * Whether a live push transport of this session puts a message's text in front of its agent, projected beside `delivery`. 0 is the safe side: the write is then no read, and the row stays unread.
     */
    up(db) {
      const columns = tableColumnNames(db, "sessions")
      if (columns.size > 0 && !columns.has("shows_text")) {
        db.run(assertSingleStatement("ALTER TABLE sessions ADD COLUMN shows_text INTEGER NOT NULL DEFAULT 0"))
      }
    },
  },
]

/**
 * #43635: fold each saved runtime rename (21454's `launch_renames`) into its launch's own session row, then drop the
 * table. A saved label is applied only where no other row holds that name; otherwise the row keeps its name and the
 * dropped label is named, with its launch tuple and both names, so nothing rolls back silently. A verified row's
 * adopted label still passes the persona check at its next register. Safe to run twice: the drop is last, and a
 * database without the table answers one line saying so.
 */
export function convergeLaunchRenames(db: Database): string[] {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'launch_renames'").get()
  if (exists === null) return [LAUNCH_RENAMES_ALREADY_GONE]
  const lines: string[] = []
  const saved = db
    .prepare("SELECT launch_id, launch_parent_pid, name FROM launch_renames ORDER BY launch_id, launch_parent_pid")
    .all() as Array<{ launch_id: string; launch_parent_pid: number; name: string }>
  for (const rename of saved) {
    const tuple = `launch ${rename.launch_id} parent ${rename.launch_parent_pid}`
    const row = db
      .prepare(
        "SELECT id, name FROM sessions WHERE launch_id = ? AND launch_parent_pid = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(rename.launch_id, rename.launch_parent_pid) as { id: string; name: string } | null
    if (row === null) {
      lines.push(`launch_renames converge: dropped "${rename.name}" for ${tuple}: no session row holds that launch`)
      continue
    }
    if (row.name === rename.name) continue
    const holder = db.prepare("SELECT id FROM sessions WHERE name = ? AND id != ?").get(rename.name, row.id) as {
      id: string
    } | null
    if (holder !== null) {
      lines.push(
        `launch_renames converge: kept "${row.name}" for ${tuple}, dropped saved "${rename.name}": session ${holder.id} holds that name`,
      )
      continue
    }
    db.prepare("UPDATE sessions SET name = ? WHERE id = ?").run(rename.name, row.id)
    lines.push(`launch_renames converge: ${tuple} session ${row.id} "${row.name}" -> saved "${rename.name}"`)
  }
  db.run("DROP TABLE launch_renames")
  // @cto 42d1b1cc (#43676): a fresh store creates the table empty (migration 21), so folding nothing has
  // nothing to say; only a non-empty fold reports its count. Row-level lines above are unaffected.
  if (saved.length > 0) {
    lines.push(`launch_renames converge: folded ${saved.length} saved renames and dropped the table`)
  }
  return lines
}

/** The schema terminus `openDatabase` upgrades to — derived from the same
 * `MIGRATIONS.at(-1)` it uses, so a test can never pin a stale literal. */
const latestMigration = MIGRATIONS.at(-1)
if (latestMigration === undefined) throw new Error("Tribe database has no schema migrations")
export const CURRENT_SCHEMA_VERSION: number = latestMigration.version

// ---------------------------------------------------------------------------
// Prepared statements
// ---------------------------------------------------------------------------

/**
 * The default-wake/stop-line message types — the ONE canonical set (19442). A
 * message of one of these types is "actionable" when it is either direct or
 * an untaken tracked actionable message owned by the mailbox. `inbox.wait` gates on it and the
 * chief-absence watchdog counts it. Durable attention additionally carries
 * newly classified direct responses without making them default wakeups.
 */
export const ACTIONABLE_TYPES = TRIBE_ACTIONABLE_TYPES
export const ACTIONABLE_TYPES_SET: ReadonlySet<string> = new Set(ACTIONABLE_TYPES)
export const CORRELATED_REPLY_TYPES = ["response", "status"] as const
export const CORRELATED_REPLY_TYPES_SET: ReadonlySet<string> = new Set(CORRELATED_REPLY_TYPES)
/** 31171 — direct types that settle a request (`settlesRequestOpenedBy`,
 *  `readInboxWaitWokenBy`, and `sendMessage`). Defined once so focus-mode push
 *  and inbox-wait agree on which types carry `correlatedReply` /
 *  `settles_request_id` (`status` never settles). */
export const SETTLES_REQUEST_TYPES = ["response", "verdict"] as const
export const SETTLES_REQUEST_TYPES_SET: ReadonlySet<string> = new Set(SETTLES_REQUEST_TYPES)
/** Direct types that implicitly open a semantic response ball. Verdict remains
 * wakeable/actionable but does not manufacture a second obligation unless the
 * sender explicitly supplies `request`. */
export const AUTO_TRACK_TYPES = TRIBE_AUTO_TRACK_TYPES
export const AUTO_TRACK_TYPES_SET: ReadonlySet<string> = new Set(AUTO_TRACK_TYPES)
export const ACTIONABLE_TYPES_SQL = ACTIONABLE_TYPES.map((t) => `'${t}'`).join(", ")
export const CORRELATED_REPLY_TYPES_SQL = CORRELATED_REPLY_TYPES.map((type) => `'${type}'`).join(", ")
/** One canonical durable-attention classification: default-wake actionables
 * plus rows atomically classified at insertion (currently direct responses,
 * ref-bound persona status/notify, and verified persona broadcasts with topic IS NULL — #38796). */
/**
 * #43321: the rows an owner's ref answer can be (refAnswerMatchSql), as the partial indexes
 * idx_messages_answer_ref_read and idx_messages_archive_answer_ref_read declare them. refAnswerMatchSql repeats
 * these terms so the planner can use the index; a test pins that both probes SEARCH and never SCAN.
 */
export const ANSWER_REF_READ_WHERE_SQL = "kind = 'direct' AND type IN ('status', 'response') AND ref IS NOT NULL"

/**
 * #43449: send admission's recent-senders directory (handlers.ts): every name that sent within $since. The live half
 * reads idx_messages_ts_sender INDEXED BY, as a covering range over the window. Left to the planner, the UNION walked
 * all of idx_messages_sender_ts (692k rows, about 18 MB) on every send to get senders in merge order, though the
 * 4-hour window holds about 28k rows. INDEXED BY also fails loudly if the index ever disappears (#29521's pattern).
 */
export const RECENT_SENDERS_SQL =
  "SELECT DISTINCT sender AS name FROM messages INDEXED BY idx_messages_ts_sender WHERE ts >= $since UNION SELECT sender AS name FROM messages_archive WHERE ts >= $since"

export const ATTENTION_PREDICATE_SQL = `(type IN (${ACTIONABLE_TYPES_SQL}) OR attention_required = 1)`

/**
 * #38796 (@cto 7767f5fe): durable cursor floor for verified persona broadcast
 * attention rows (`recipient = '*'`, `kind = 'broadcast'`, `attention_required = 1`).
 *
 * Uses `mailbox_cursors.last_actionable_seq` whenever a non-zero durable cursor
 * exists (surviving daemon restarts that reset ephemeral `sessions.last_inbox_pull_seq`).
 * Before a seat has acknowledged any durable cursor (brand-new seat or `advance:false`
 * read), falls back to its initial `sessions.last_inbox_pull_seq` (tail at first join)
 * so new seats never inherit historical broadcasts and `mailbox_cursors` stays untouched
 * until the seat reads its mailbox.
 */
export function broadcastAttentionCursorSql(recipientParam = "$name"): string {
  return `COALESCE(
    NULLIF((SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = ${recipientParam}), 0),
    (SELECT COALESCE(MIN(last_inbox_pull_seq), 0) FROM sessions WHERE name = ${recipientParam})
  )`
}

/** 33650: a ball outcome fact's obligation identity is its PAYLOAD request_id —
 * `ref` usually equals it, but legacy facts carry a third id there. A fact with
 * no usable identity (content not JSON, request_id missing, not a string or
 * empty) indexes as NULL: the UNASSIGNABLE bucket, never "unrelated", which a
 * scoped reader probes and replays through the shared parser so it fails loud
 * (@cto 2c7f2ee1). The write that carries such a fact still succeeds. The
 * index and every statement that seeks it must spell this expression and
 * predicate exactly, or the planner cannot use the index. */
const BALL_FACT_REQUEST_ID_SQL =
  "(CASE WHEN json_valid(content) AND json_type(content, '$.request_id') = 'text' AND json_extract(content, '$.request_id') <> '' THEN json_extract(content, '$.request_id') END)"
const BALL_FACT_PREDICATE_SQL = "kind = 'event' AND type IN ('event.ball.expired', 'event.ball.settled')"
const ballFactRequestIndexSql = (table: "messages" | "messages_archive"): string =>
  `CREATE INDEX IF NOT EXISTS idx_${table}_ball_fact_request ON ${table}(${BALL_FACT_REQUEST_ID_SQL}, ts) WHERE ${BALL_FACT_PREDICATE_SQL}`
/** 33650: replies seek by the id they answer. No existing index leads with
 * `reply`, so the owed fold's reply read walked every direct row. */
const directReplyIndexSql = (table: "messages" | "messages_archive"): string =>
  `CREATE INDEX IF NOT EXISTS idx_${table}_direct_reply ON ${table}(reply, sender) WHERE kind = 'direct' AND reply IS NOT NULL`

/** What wakes an idle owner's inbox-wait: an ordinary actionable type. */
export function wakePredicateSql(alias: string): string {
  return `${alias}.type IN (${ACTIONABLE_TYPES_SQL})`
}

/**
 * #42663 — the push wake rule for a DIRECT row, in SQL: true iff `shouldDeliver` (compose/with-broadcast.ts) pushes
 * this row's wakeup to `sessionExpr` under its stored `filterModeExpr`. Built from the same constants that function
 * reads (ACTIONABLE_TYPES, and SETTLES_REQUEST_TYPES via `settlesRequestOpenedBy`); a change to either side fails
 * 42663-one-wake-rule.test.ts, which drives both over every row class and mode.
 *
 * Focus wakes for an actionable type or a reply settling a request this seat opened, never for a ref-bound
 * status/notify (#29535). Normal and ambient wake for every direct row (normal's mute covers broadcasts only); no
 * session row means normal, as `if (!filter) return true` does. Incidents never push.
 *
 * The inbox-lag alarms (`waking_rows`) read this, so a seat is never paged about a row push could not wake it for.
 */
export function directPushWakePredicateSql(alias: string, sessionExpr: string, filterModeExpr: string): string {
  return `(${alias}.is_incident = 0 AND (
        COALESCE(NULLIF(${filterModeExpr}, ''), 'normal') != 'focus'
        OR ${alias}.type IN (${ACTIONABLE_TYPES_SQL})
        OR (${alias}.type IN (${SETTLES_REQUEST_TYPES.map((t) => `'${t}'`).join(", ")}) AND ${alias}.correlated_reply_requester = ${sessionExpr})
      ))`
}

/** Incident observations are emitter-owned state, never recipient-actionable work.
 * Identity survives subsequent observations and clear; the public send surface
 * permits an incident to carry any message type. */
export function noOpenIncidentAttentionPredicateSql(alias: string): string {
  return `${alias}.is_incident = 0`
}

/** Every durable message column except rowid, which archive writers map to seq.
 * Both archive owners use this list on both sides of their copy. */
export const MESSAGE_ARCHIVE_COLUMNS = [
  "id",
  "type",
  "sender",
  "recipient",
  "kind",
  "content",
  "bead_id",
  "ref",
  "ts",
  "delivery",
  "topic",
  "room_id",
  "request",
  "reply",
  "correlated_reply_requester",
  "summary",
  "session_id",
  "attention_required",
  "wakes_owner",
  "is_incident",
  "sender_authority",
  "incident_data",
  "incident_via",
  "alarm",
  "delivered_at",
].join(", ")

type TakingStatusSubjectSql = {
  readonly owner: string
  readonly requester: string
}

function takingStatusSubjectMatchSql(receipt: string, subject: TakingStatusSubjectSql): string {
  return `${receipt}.kind = 'direct'
      AND ${receipt}.type = 'status'
      AND ${receipt}.sender = ${subject.owner}
      AND ${receipt}.recipient = ${subject.requester}`
}

/** Structured owner receipt: status threads the request without settling its ball. */
function takingStatusMatchSql(receipt: string, subject: TakingStatusSubjectSql, ref: string): string {
  return `${takingStatusSubjectMatchSql(receipt, subject)}
      AND ${receipt}.ref IS NOT NULL
      AND ${receipt}.ref = ${ref}`
}

/**
 * #43321 (@cto ca910efd): the owner's own in-flight answer naming the request by ref, a status (a TAKING receipt) or
 * a response (progress), reads that request. Only the read: a response by ref never counts as taking the ball.
 */
function refAnswerMatchSql(receipt: string, subject: TakingStatusSubjectSql, ref: string): string {
  return `${receipt}.kind = 'direct'
      AND ${receipt}.type IN ('status', 'response')
      AND ${receipt}.sender = ${subject.owner}
      AND ${receipt}.recipient = ${subject.requester}
      AND ${receipt}.ref IS NOT NULL
      AND ${receipt}.ref = ${ref}`
}

/**
 * Selective reply/taking retirement over the existing durable message
 * correlation. A taking status retires attention but never the open ball;
 * only a structured reply settles that tracker row.
 * A recipient-wide cursor cannot express this safely: advancing it for one
 * reply could swallow an unrelated older actionable row.
 */
/** 21757 — `alias` is a direct actionable row its recipient has not read:
 *  actionable by type or flag, not retired by a later reply or TAKING, and
 *  above the recipient's mailbox cursor. This is the untracked branch of
 *  selectAttention restated for one row, so retention and attention agree on
 *  what "unread" means. */
export function unreadDirectActionablePredicateSql(alias: string): string {
  return `${alias}.kind = 'direct'
      AND (${alias}.type IN (${ACTIONABLE_TYPES_SQL}) OR ${alias}.attention_required = 1)
      AND ${unretiredAttentionPredicateSql(alias)}
      AND ${alias}.rowid > COALESCE((SELECT c.last_actionable_seq FROM mailbox_cursors c WHERE c.recipient = ${alias}.recipient), 0)`
}

/** 21757 — an unread direct actionable whose recipient is live (read its
 *  mailbox inside the retention live window). The archive-move batch never
 *  takes such a row: moving it would drop it from `actionable_unread`
 *  without a read, which is the defect class 21757 exists to close. A
 *  recipient with no cursor row has never read and is not live. */
export function protectedUnreadAttentionPredicateSql(alias: string): string {
  return `${unreadDirectActionablePredicateSql(alias)}
      AND EXISTS (
        SELECT 1 FROM mailbox_cursors live
        WHERE live.recipient = ${alias}.recipient
          AND COALESCE(live.last_attention_read_at, live.updated_at) >= $live_cutoff
      )`
}

/**
 * #38555 / #39021: per-(recipient, message_id) read mark written by receipt-bearing
 * `ids` fetches (`handleFetch` / `cli_session_fetch_read_v1`). Direct rows pass the
 * default `${alias}.recipient`; broadcast rows (`recipient = '*'`) pass the reader
 * parameter (e.g. `"$name"`) so reading a broadcast retires it for that reader alone.
 */
function noExplicitReadPredicateSql(alias: string, recipientExpr = `${alias}.recipient`): string {
  return `NOT EXISTS (
    SELECT 1
    FROM message_reads AS mr
    WHERE mr.recipient = ${recipientExpr}
      AND mr.message_id = ${alias}.id
  )`
}

export function unretiredAttentionPredicateSql(
  alias: string,
  source: { readonly relation: "messages" | "journal"; readonly sequence: "rowid" | "seq" } = {
    relation: "messages",
    sequence: "rowid",
  },
): string {
  const row = `${alias}.`
  /** One "has a reply already landed?" probe against one physical table. */
  const noReplyIn = (table: string, sequence: string, as: string) => `NOT EXISTS (
    SELECT 1
    FROM ${table} AS ${as}
    WHERE ${as}.kind = 'direct'
      AND ${as}.sender = ${row}recipient
      AND ${as}.recipient = ${row}sender
      AND ${as}.${sequence} > ${row}${source.sequence}
      AND ${as}.reply = COALESCE(${row}request, ${row}id)
  )`
  const noTakingStatusRefIn = (table: string, sequence: string, as: string, ref: string) => `NOT EXISTS (
    SELECT 1
    FROM ${table} AS ${as}
    WHERE ${refAnswerMatchSql(
      as,
      {
        owner: `${row}recipient`,
        requester: `${row}sender`,
      },
      ref,
    )}
      AND ${as}.${sequence} > ${row}${source.sequence}
  )`
  const noTakingStatusIn = (table: string, sequence: string, suffix: string) =>
    `${noTakingStatusRefIn(table, sequence, `taking_request_${suffix}`, `${row}request`)}
    AND ${noTakingStatusRefIn(table, sequence, `taking_message_${suffix}`, `${row}id`)}`
  const noExplicitRead = noExplicitReadPredicateSql(alias)
  const noRetirementIn = (table: string, sequence: string, suffix: string) =>
    `${noReplyIn(table, sequence, `reply_${suffix}`)}
    AND ${noTakingStatusIn(table, sequence, suffix)}`

  if (source.relation === "messages") {
    return `${noRetirementIn("messages", "rowid", "message")}\n    AND ${noExplicitRead}`
  }

  // `journal` is a CTE — `messages UNION ALL messages_archive`. Probing it
  // directly forced SQLite to MATERIALISE all ~158k rows and then scan that
  // materialisation once per candidate row, because a CTE carries no indexes.
  // Splitting the probe across the two base tables asks the same question —
  // "no reply anywhere in the journal" is "no reply in messages AND none in
  // the archive", and the two share one sequence space — but each half is now
  // an index lookup. Measured on the live journal: projectHealthCadence across
  // 30 sessions fell from 6,339 ms / 1,656,368 page reads to 456 ms / 364,091.
  //
  // The residue is the OUTER `FROM journal AS m`, which still materialises the
  // union once per statement. That is linear in journal size rather than
  // quadratic, and removing it means splitting three aggregate queries across
  // both tables and recombining in TypeScript — a separate change against an
  // on-demand path, not this one against the continuous burn.
  return `${noRetirementIn("messages", "rowid", "message")}
    AND ${noRetirementIn("messages_archive", "seq", "archived")}
    AND ${noExplicitRead}`
}

/**
 * `match` decides what counts: a TAKING status for owed accounting (the default), or #43321's wider own answer by
 * ref (status or response) for attention, which only reads the request and never takes its ball.
 */
function untakenPendingBallPredicateSql(
  alias: string,
  originalSequence: string,
  match: typeof takingStatusMatchSql = takingStatusMatchSql,
): string {
  const subject = {
    owner: `${alias}.recipient`,
    requester: `${alias}.sender`,
  }
  const noTakingStatusRefIn = (table: string, receipt: string, sequence: string, ref: string) => `NOT EXISTS (
    SELECT 1
    FROM ${table} AS ${receipt}
    WHERE ${match(receipt, subject, ref)}
      AND ${receipt}.${sequence} > ${originalSequence}
  )`
  const noTakingStatusIn = (table: string, sequence: string, suffix: string) =>
    `${noTakingStatusRefIn(table, `taking_request_${suffix}`, sequence, `${alias}.request_id`)}
    AND ${noTakingStatusRefIn(table, `taking_message_${suffix}`, sequence, `${alias}.message_id`)}`
  return `${noTakingStatusIn("messages", "rowid", "message")}
    AND ${noTakingStatusIn("messages_archive", "seq", "archived")}`
}

const TRACKED_ATTENTION_SEQUENCE_SQL = "COALESCE(m.rowid, a.seq)"
const TRACKED_ATTENTION_MESSAGE_JOIN_SQL = `FROM pending_request AS p INDEXED BY idx_pending_recipient
  LEFT JOIN messages AS m ON m.id = p.message_id
  LEFT JOIN messages_archive AS a ON a.id = p.message_id`
const TRACKED_ATTENTION_FETCH_COLUMNS_SQL = `COALESCE(m.id, a.id) AS id,
  ${TRACKED_ATTENTION_SEQUENCE_SQL} AS rowid,
  COALESCE(m.type, a.type) AS type,
  COALESCE(m.sender, a.sender) AS sender,
  COALESCE(m.recipient, a.recipient) AS recipient,
  COALESCE(m.content, a.content) AS content,
  COALESCE(m.bead_id, a.bead_id) AS bead_id,
  COALESCE(m.ref, a.ref) AS ref,
  COALESCE(m.reply, a.reply) AS reply,
  COALESCE(m.ts, a.ts) AS ts,
  COALESCE(m.delivery, a.delivery) AS delivery,
  COALESCE(m.topic, a.topic) AS topic,
  COALESCE(m.room_id, a.room_id) AS room_id,
  COALESCE(m.summary, a.summary) AS summary,
  COALESCE(m.attention_required, a.attention_required) AS attention_required,
  COALESCE(m.is_incident, a.is_incident) AS is_incident,
  COALESCE(m.sender_authority, a.sender_authority) AS sender_authority,
  COALESCE(m.session_id, a.session_id) AS session_id,
  COALESCE(m.request, a.request) AS request`

/** Tracked attention belongs to a mailbox through its existing pending owner
 * row, independent of whether the original message was direct or broadcast.
 * Incidents remain pending-only because their source message is not an
 * actionable type. Resolve from either retention tier so an open ball cannot
 * disappear merely because its source message was archived. */
export const NON_EVENT_KINDS_SQL = "'direct', 'broadcast'"

function trackedAttentionPredicateSql(ownerParameter = "$name"): string {
  return `p.recipient = ${ownerParameter}
    AND p.request_kind != 'incident'
    AND COALESCE(m.kind, a.kind) IN (${NON_EVENT_KINDS_SQL})
    AND ${untakenPendingBallPredicateSql("p", TRACKED_ATTENTION_SEQUENCE_SQL, refAnswerMatchSql)}
    AND ${trackedResponseCursorGateSql(ownerParameter)}`
}

/** 27959 — 22203 keeps an untaken ball visible past the mailbox cursor on
 * purpose, because its recipient can take or settle it. A response's ROW is
 * different: the response IS the answer, so once a read has returned its body
 * (the drain, the MCP fetch), presenting the row again tells the seat nothing.
 * It therefore takes the untracked branch's cursor gate. The obligation is
 * untouched: a response whose sender tracked it keeps its ball in pending_balls
 * until the recipient settles it by replying, and requests/queries/assigns keep 22203's
 * exemption in full. */
function trackedResponseCursorGateSql(ownerParameter: string): string {
  return `(COALESCE(m.type, a.type) != 'response'
    OR (${TRACKED_ATTENTION_SEQUENCE_SQL} > COALESCE(
      (SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = ${ownerParameter}), 0)
      AND NOT EXISTS (
        SELECT 1
        FROM message_reads AS mr
        WHERE mr.recipient = ${ownerParameter}
          AND mr.message_id = COALESCE(m.id, a.id)
      )))`
}

// 30029: the tracked branch carries no type filter. Pending ownership is the
// obligation; a row that opened a ball owned by the waiter is attention and a
// wake whatever its type. The untracked direct branch above keeps its
// actionable-type/attention_required classification.

/** One attention projection for both a mailbox and the fleet health read.
 *  It reads idx_messages_unread_counts (the covering sibling of the candidate
 *  index) so a count is an index-only range: #43526 measured 19.96 MB of table
 *  pages for 78 mailboxes before it and 2.85 MB after. */
function unreadAttentionSql(recipient: string): string {
  return `
    SELECT m.id, m.ts
    FROM messages AS m INDEXED BY idx_messages_unread_counts
    WHERE m.recipient = ${recipient}
      AND m.kind = 'direct'
      AND m.sender != ${recipient}
      AND ${ATTENTION_PREDICATE_SQL}
      AND ${noOpenIncidentAttentionPredicateSql("m")}
      AND ${unretiredAttentionPredicateSql("m")}
      -- 38730 (@cto e324926d): a COUNT only what is owed. A row whose ball was
      -- closed by hand is still PRESENTED (29327, via selectAttention), but it
      -- is never unread work again. Keeping this in the count alone is what lets
      -- the next read still show it labeled settled.
      AND ${unsettledAttentionPredicateSql("m")}
      AND m.rowid > COALESCE((SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = ${recipient}), 0)
    UNION
    SELECT COALESCE(m.id, a.id) AS id, COALESCE(m.ts, a.ts) AS ts
    ${TRACKED_ATTENTION_MESSAGE_JOIN_SQL}
    WHERE ${trackedAttentionPredicateSql(recipient)}
      AND COALESCE(m.sender, a.sender) != ${recipient}
  `
}

/** A TAKING receipt is durable evidence for an open ball. Keep it through
 * archive retention until the structured reply removes the pending row. */
function takingStatusForOpenRequestMatchSql(
  receipt: string,
  receiptSequence: string,
  pending: string,
  originalSequence: string,
): string {
  return `${takingStatusSubjectMatchSql(receipt, { owner: `${pending}.recipient`, requester: `${pending}.sender` })}
    AND ${receipt}.ref IS NOT NULL
    AND ${receipt}.ref IN (${pending}.request_id, ${pending}.message_id)
    AND ${receipt}.${receiptSequence} > ${originalSequence}`
}

/** Health requires the original; full pending preserves the explicit zero fallback.
 * Both projections use the same reciprocal receipt matcher and aggregate. */
function takingReceiptsForOpenBallsSql(
  originalSequence:
    | "COALESCE(pending_message.rowid, pending_archive.seq)"
    | "COALESCE(pending_message.rowid, pending_archive.seq, 0)",
): string {
  return `
    SELECT request_id, recipient, message_id, MAX(taking_receipt_at_ms) AS taking_receipt_at_ms
    FROM (
      SELECT p.request_id AS request_id, p.recipient, p.message_id, r.ts AS taking_receipt_at_ms
      FROM pending_request p
      LEFT JOIN messages pending_message ON pending_message.id = p.message_id
      LEFT JOIN messages_archive pending_archive ON pending_archive.id = p.message_id
      CROSS JOIN messages r INDEXED BY idx_messages_status_ref_retire ON ${takingStatusForOpenRequestMatchSql("r", "rowid", "p", originalSequence)}
      UNION ALL
      SELECT p.request_id AS request_id, p.recipient, p.message_id, r.ts AS taking_receipt_at_ms
      FROM pending_request p
      LEFT JOIN messages pending_message ON pending_message.id = p.message_id
      LEFT JOIN messages_archive pending_archive ON pending_archive.id = p.message_id
      CROSS JOIN messages_archive r INDEXED BY idx_messages_archive_status_ref_retire ON ${takingStatusForOpenRequestMatchSql("r", "seq", "p", originalSequence)}
    )
    GROUP BY request_id, recipient, message_id
  `
}

/** One correlation, two callers — so the attention classification and the
 *  opt-in wake arm cannot drift (@cto 29535).
 *
 *  `refExpr` names an open request ball that `partyExpr` is on `side` of:
 *  - `either` — the insert-time classification's question. C2 (@cto c49b6d2a):
 *    a direct status/notify whose ref names a live ball EITHER party holds is
 *    attention: "a TAKING receipt to the requester, a precision to the owner,
 *    a third seat's status on a live ball".
 *  - `requester` — the opt-in wake arm's narrower question. Only the seat that
 *    REQUESTED the ball is woken: an owner-side precision stays quiet.
 *
 *  Attention is wider than waking, deliberately: a row can be counted without
 *  costing a model turn. The wake arm is reached only under
 *  `$include_correlated_replies`, so this widens no default wake class. */
/** The one spelling of "this ref names an open request ball" — the row match,
 *  shared by {@link refBoundOpenRequestPredicateSql} and the statement that
 *  resolves the ball's two sides for the insert-driven JS path (29541). */
export function refBoundOpenRequestMatchSql(refExpr: string, alias: string): string {
  return `(${alias}.request_id = ${refExpr} OR ${alias}.message_id = ${refExpr})
							AND ${alias}.request_kind = 'request'`
}

/** The one spelling of "…whose holder is `party` on `side`". */
export function refBoundOpenRequestPartySql(partyExpr: string, side: "either" | "requester", alias: string): string {
  return side === "requester"
    ? `${alias}.sender = ${partyExpr}`
    : `(${alias}.recipient = ${partyExpr} OR ${alias}.sender = ${partyExpr})`
}

export function refBoundOpenRequestPredicateSql(
  refExpr: string,
  partyExpr: string,
  side: "either" | "requester",
): string {
  return `${refExpr} IS NOT NULL AND EXISTS (
						SELECT 1 FROM pending_request
						WHERE ${refBoundOpenRequestMatchSql(refExpr, "pending_request")}
							AND ${refBoundOpenRequestPartySql(partyExpr, side, "pending_request")}
					)`
}

/** 30490 — inbox-lag attention counts only rows that are still open balls or
 *  still unsettled actionable rows. A ball-bearing row (`request` set) is
 *  open iff its tracker row is still in `pending_request` for that recipient
 *  (29327: closePendingRequest deletes the tracker row, and the missing row
 *  is the one authority). A correlated `status`/`notify` row whose `ref`
 *  classified it as attention at insert stays attention only while that
 *  referenced request ball remains open. `selectAttention` deliberately omits
 *  this predicate so `settlementBatch` can still present and label unread
 *  closed-ball rows `{ settled: true }` on the recipient's next read. */
export function unsettledAttentionPredicateSql(alias: string): string {
  const row = `${alias}.`
  return `(${row}request IS NULL OR ${row}request = '' OR EXISTS (
    SELECT 1
    FROM pending_request AS pending_ball
    WHERE pending_ball.recipient = ${row}recipient
      AND pending_ball.request_kind != 'incident'
      AND (pending_ball.request_id = ${row}request OR pending_ball.message_id = ${row}id)
  ))
    AND (${row}type NOT IN ('status', 'notify') OR ${row}ref IS NULL OR ${row}ref = '' OR ${refBoundOpenRequestPredicateSql(`${row}ref`, `${row}recipient`, "either")})`
}

function takingStatusProtectsOpenBallPredicateSql(receipt: string, receiptSequence: string): string {
  const pending = "taking_pending"
  const originalMessage = "taking_original_message"
  const originalArchive = "taking_original_archive"
  return `${receipt}.kind = 'direct'
    AND ${receipt}.type = 'status'
    AND ${receipt}.ref IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM pending_request AS ${pending}
      LEFT JOIN messages AS ${originalMessage} ON ${originalMessage}.id = ${pending}.message_id
      LEFT JOIN messages_archive AS ${originalArchive} ON ${originalArchive}.id = ${pending}.message_id
      WHERE ${takingStatusForOpenRequestMatchSql(receipt, receiptSequence, pending, `COALESCE(${originalMessage}.rowid, ${originalArchive}.seq)`)}
    )`
}

/** 27889 — the single "an archived row may be deleted" predicate, shared by
 *  the delete selection, the full-row export that MUST precede it, and the
 *  by-id re-verify read that guards the delete. One definition, so the export
 *  and the delete can never disagree about which rows are eligible. */
function archiveDeleteEligiblePredicateSql(
  archive: string,
  cutoffParam = "$cutoff",
  cursorFloorParam = "$cursor_floor",
): string {
  return `${archive}.ts < ${cutoffParam}
      AND ${archive}.seq <= ${cursorFloorParam}
      AND NOT EXISTS (SELECT 1 FROM pending_request p WHERE p.message_id = ${archive}.id)
      AND NOT (${takingStatusProtectsOpenBallPredicateSql(archive, "seq")})`
}

/** 27889 — the full archive row (the export file's unit), alias-qualified so
 *  every archive statement can share it. */
const MESSAGE_ARCHIVE_COLUMNS_ALIASED = MESSAGE_ARCHIVE_COLUMNS.split(", ")
  .map((column) => `a.${column}`)
  .join(", ")

/** 31171 — SQL for {@link TribeStatements.selectCorrelatedRequestForResponse},
 *  exported so the query-plan guard test plans the statement's own SQL rather
 *  than a hand-copied string. */
export const SELECT_CORRELATED_REQUEST_FOR_RESPONSE_SQL = `
	SELECT request_id, sender AS requester
	FROM pending_request
	WHERE request_id = $target_id
		AND recipient = $responder
		AND sender = $requester
		AND request_kind = 'request'
	UNION ALL
	SELECT request_id, sender AS requester
	FROM pending_request
	WHERE message_id = $target_id
		AND recipient = $responder
		AND sender = $requester
		AND request_kind = 'request'
	UNION ALL
	SELECT request AS request_id, sender AS requester
	FROM messages
	WHERE id = $target_id
		AND request IS NOT NULL
		AND is_incident = 0
		AND sender = $requester
		AND ((kind = 'direct' AND recipient = $responder) OR kind = 'broadcast')
	UNION ALL
	SELECT request AS request_id, sender AS requester
	FROM messages
	WHERE request = $target_id
		AND request IS NOT NULL
		AND is_incident = 0
		AND sender = $requester
		AND ((kind = 'direct' AND recipient = $responder) OR kind = 'broadcast')
	UNION ALL
	SELECT request AS request_id, sender AS requester
	FROM messages_archive
	WHERE id = $target_id
		AND request IS NOT NULL
		AND is_incident = 0
		AND sender = $requester
		AND ((kind = 'direct' AND recipient = $responder) OR kind = 'broadcast')
	UNION ALL
	SELECT request AS request_id, sender AS requester
	FROM messages_archive
	WHERE request = $target_id
		AND request IS NOT NULL
		AND is_incident = 0
		AND sender = $requester
		AND ((kind = 'direct' AND recipient = $responder) OR kind = 'broadcast')
	LIMIT 1
`

export type TribeStatements = ReturnType<typeof createStatements>

/** The #43526 newest-leave-fact reads, as text so a test can pin each plan.
 *  Each tier is one descent of (type, ref, ts DESC) with LIMIT 1. */
export const NEWEST_SESSION_LEFT_FACT_LIVE_SQL = `
		SELECT ts, content FROM messages INDEXED BY idx_messages_event_type_ref_ts
		WHERE kind = 'event' AND type = 'event.session.left' AND ref = $member_id
		ORDER BY ts DESC
		LIMIT 1
	`
export const NEWEST_SESSION_LEFT_FACT_ARCHIVED_SQL = `
		SELECT ts, content FROM messages_archive INDEXED BY idx_messages_archive_event_type_ref_ts
		WHERE kind = 'event' AND type = 'event.session.left' AND ref = $member_id
		ORDER BY ts DESC
		LIMIT 1
	`

/** The #43526 fleet-wide unread read, as text so a test can pin its plan.
 *  Recipients come from the partial candidate index plus pending_request (the
 *  tracked-ball arm), and each count walks the covering idx_messages_unread_counts
 *  by (recipient, rowid) — index-only, so it never reads a message page. */
export const GET_ALL_UNREAD_DMS_SQL = `
      WITH recipients AS (
        SELECT DISTINCT recipient
        -- #29521 ruling 0ce10d30 still forbids an uncovered enumeration, and #43526
        -- (@cto 72857997) narrowed it to the partial candidate index: a count
        -- above zero implies this predicate, and pending_request covers the
        -- tracked-ball recipients, so the list below is unchanged (43 rows,
        -- 3,379 unread, measured against the 59 MB form).
        FROM messages INDEXED BY idx_messages_unread_candidates
        WHERE recipient != '*' AND kind = 'direct' AND ${ATTENTION_PREDICATE_SQL}
        UNION
        SELECT recipient FROM pending_request
      ), unread AS MATERIALIZED (
        SELECT n.recipient,
          (SELECT COUNT(*) FROM (${unreadAttentionSql("n.recipient")})) AS count
        FROM recipients AS n
      )
      SELECT recipient, count FROM unread WHERE count > 0
    `

export function createStatements(db: Database) {
  return {
    // Identity omission is not revocation. A legacy provider-parent transport
    // can reconnect before its launch-bearing child after daemon restart; the
    // adopted durable member must retain the provenance that child promoted.
    // Explicit non-null values still replace the prior identity.
    // #42503: the same launch reconnecting (a daemon restart, not a seat restart) keeps its started_at, which bounds
    // the acted-since-delivery retirement and the coordination watch tracking window. Right-hand columns read the old row.
    upsertSession: db.prepare(`
		INSERT INTO sessions (id, name, role, domains, pid, cwd, project_id, claude_session_id, claude_session_name, identity_token, mailbox_authority_hash, launch_id, launch_parent_pid, launch_parent_start_time, started_at, updated_at, delivery, account, provider)
		VALUES ($id, $name, $role, $domains, $pid, $cwd, $project_id, $claude_session_id, $claude_session_name, $identity_token, $mailbox_authority_hash, $launch_id, $launch_parent_pid, $launch_parent_start_time, $now, $now, COALESCE($delivery, 'push'), $account, $provider)
		ON CONFLICT(id) DO UPDATE SET
			name = $name, role = $role, domains = $domains,
			pid = $pid, cwd = $cwd, project_id = $project_id, claude_session_id = $claude_session_id,
			claude_session_name = $claude_session_name,
			identity_token = COALESCE($identity_token, identity_token),
			mailbox_authority_hash = COALESCE($mailbox_authority_hash, mailbox_authority_hash),
			launch_id = COALESCE($launch_id, launch_id),
			launch_parent_pid = COALESCE($launch_parent_pid, launch_parent_pid),
			-- The start time belongs to the pid it was read for: a new pid brings its own, even none.
			launch_parent_start_time = CASE WHEN $launch_parent_pid IS NULL THEN launch_parent_start_time ELSE $launch_parent_start_time END,
			started_at = CASE
				WHEN $launch_id IS NOT NULL AND $launch_parent_pid IS NOT NULL
					AND launch_id IS $launch_id AND launch_parent_pid IS $launch_parent_pid
				THEN started_at ELSE $now END,
			updated_at = $now,
			delivery = COALESCE($delivery, delivery, 'push'),
			account = COALESCE($account, account),
			provider = COALESCE($provider, provider)
	`),

    /**
     * The one attention classifier every "actionable" reader shares: requests,
     * queries, assigns and verdicts are actionable by type (ACTIONABLE_TYPES),
     * and this column carries the rest. A direct response is attention. A direct
     * status or notify between explicit personas (`$between_personas`,
     * tribe-wire/lib/persona-name) is attention ONLY when its ref names a ball
     * the recipient is party to and that is still open — a TAKING receipt to the
     * requester, a precision to the owner, a third seat's status on a live ball.
     * Without one it is ambient: written to the socket, drained and in history, never
     * attention and never counted (C2, @cto c49b6d2a, which replaced ruling C
     * after @chief measured 66.6 attention rows an hour against a 15 bound).
     * A closed ball's row is deleted, so its ref no longer counts; watchers,
     * anonymous senders and broadcasts carry no sigil and stay ambient.
     */
    insertMessage: db.prepare(
      assertSingleStatement(`
		INSERT OR IGNORE INTO messages (id, type, sender, recipient, kind, content, bead_id, ref, ts,
			delivery, topic, room_id, request, reply, correlated_reply_requester, summary, session_id, sender_authority,
			wakes_owner, is_incident, incident_data, incident_via, alarm, attention_required)
		VALUES ($id, $type, $sender, $recipient, $kind, $content, $bead_id, $ref, $ts,
			$delivery, $topic, $room_id, $request, $reply, $correlated_reply_requester, $summary, $session_id,
			-- 25074 3d-1a: the sending session's authority at insert (sessionAuthority), NULL for a daemon-originated row.
			$sender_authority,
			-- Optional like the other classification params: an omitted $wakes_owner binds NULL, and INSERT OR IGNORE
			-- would silently drop the row on the NOT NULL column instead of failing.
			COALESCE($wakes_owner, 0),
			COALESCE($is_incident, 0),
			$incident_data,
			-- #38898: the actor a managed incident was granted through, NULL for a direct grant and every other row.
			$incident_via,
			-- #41313: a page's alarm identity as JSON, NULL on every other row.
			$alarm,
			CASE
				WHEN $attention_required = 1 THEN 1
				WHEN $kind = 'direct' AND $sender != $recipient AND $type = 'response' THEN 1
				WHEN $kind = 'direct' AND $sender != $recipient AND $type IN ('status', 'notify') AND $between_personas = 1
					AND ${refBoundOpenRequestPredicateSql("$ref", "$recipient", "either")} THEN 1
				ELSE 0
			END)
	`),
    ),

    selectMessageById: db.prepare(`SELECT rowid, ts, attention_required FROM messages WHERE id = $id
      UNION ALL SELECT seq AS rowid, ts, attention_required FROM messages_archive WHERE id = $id LIMIT 1`),
    selectMessageHeadById: db.prepare(`SELECT type, sender, recipient FROM messages WHERE id = $id
      UNION ALL SELECT type, sender, recipient FROM messages_archive WHERE id = $id LIMIT 1`),
    /** The sending session's authority facts (25074 3d-1a); no row for a daemon-originated send. */
    selectSessionAuthority: db.prepare("SELECT identity_sid FROM sessions WHERE id = $id"),

    /** The question body for an owed ball (22844). The messages table — not
     *  any windowed read — is the true retention bound; pending views join
     *  through this so an obligation is never listed without its question. */
    selectMessageContentById: db.prepare("SELECT content FROM messages WHERE id = $id"),

    /** Ball-tracker insert: opens a new pending request (one row per recipient).
     *  See @km/tribe/message-ball-tracker Phase 2. */
    openPendingRequest: db.prepare(`
		INSERT INTO pending_request (request_id, recipient, sender, opened_at, expires_at, message_id, fanout)
		VALUES ($request_id, $recipient, $sender, $opened_at, $expires_at, $message_id, $fanout)
		ON CONFLICT(request_id, recipient) DO NOTHING
	`),

    /** #34150: solicitation rows — actionable attention, never an owed ball. */
    openSolicitationRequest: db.prepare(`
			INSERT INTO pending_request (request_id, recipient, sender, opened_at, expires_at, message_id, fanout, request_kind)
			VALUES ($request_id, $recipient, $sender, $opened_at, $expires_at, $message_id, 'first', 'solicitation')
			ON CONFLICT(request_id, recipient) DO NOTHING
		`),
    insertSolicitationMeta: db.prepare(`
			INSERT INTO solicitation_meta (request_id, sender, message_id, owners, declined, claimed_by, epoch)
			VALUES ($request_id, $sender, $message_id, $owners, '[]', NULL, 1)
			ON CONFLICT(request_id) DO NOTHING
		`),
    selectSolicitationMeta: db.prepare(`
			SELECT request_id, sender, message_id, owners, declined, claimed_by, epoch
			FROM solicitation_meta WHERE request_id = $request_id
		`),
    updateSolicitationMeta: db.prepare(`
			UPDATE solicitation_meta SET declined = $declined, claimed_by = $claimed_by, epoch = $epoch
			WHERE request_id = $request_id
		`),
    deleteSolicitationMeta: db.prepare(`DELETE FROM solicitation_meta WHERE request_id = $request_id`),
    deleteSolicitationRows: db.prepare(
      `DELETE FROM pending_request WHERE request_id = $request_id AND request_kind = 'solicitation'`,
    ),
    selectSolicitationRows: db.prepare(`
			SELECT recipient, expires_at FROM pending_request
			WHERE request_id = $request_id AND request_kind = 'solicitation'
			ORDER BY recipient ASC
		`),
    deleteClaimedBallRow: db.prepare(
      `DELETE FROM pending_request WHERE request_id = $request_id AND recipient = $recipient AND request_kind = 'request'`,
    ),
    selectExpiredSolicitations: db.prepare(`
			SELECT p.request_id, p.sender, p.message_id, MIN(p.expires_at) AS expires_at
			FROM pending_request p
			WHERE p.request_kind = 'solicitation' AND p.expires_at IS NOT NULL AND p.expires_at <= $now
			GROUP BY p.request_id, p.sender, p.message_id
		`),

    /** Incident insert: the typed discriminator, not the request-id spelling,
     *  owns emitter-only settlement. Reassertion promotes a legacy row after
     *  migration and removes its request deadline; on a row that is already an
     *  incident it keeps `expires_at`, the quiet-until its owner's TAKING receipt
     *  set (31092, @cto 618f9d5a), so a monitor tick never wipes the owner's
     *  promise. `opened_at` is DELIBERATELY
     *  preserved across reassertion — it is the demand instant the rung-5
     *  escalation fold measures standing duration against (@hab/core
     *  wait-watch.ts: "the daemon upserts never touch it"); resetting it on
     *  every tick would make every incident look freshly opened forever and
     *  escalation could never fire.
     *
     *  `message_id` is NOT preserved (@hh/pm/@i/5-no-wedged-agents/22964,
     *  2026-08-19 — was previously frozen alongside opened_at, undocumented
     *  and untested): it is repointed at the reasserting tick's own message
     *  on every upsert, so a reader's displayed content (counts, ages,
     *  example refs) reflects THIS tick rather than whichever tick first
     *  opened the ball. Measured before this fix: a re-evaluating watcher
     *  could tick correctly for days while `tribe pending` still showed text
     *  frozen at first-open — one incident named a specific ball as still
     *  waiting five minutes after that exact ball had been closed, with its
     *  age frozen at the ball's original two-day-old open time. */
    /** 25662 P3 3 — the incident's standing condition for one owner, read inside sendMessage's transaction before
     *  the upsert: no row means this send OPENS the incident; a row whose message summary differs means the condition
     *  CHANGED. Both are edges that wake the owner. The summary is the condition and the body the observation, so a
     *  repeat carrying a new count or timestamp compares equal (@cto 66284cb6). */
    selectIncidentCondition: db.prepare(`
		SELECT COALESCE(m.summary, a.summary) AS summary,
			COALESCE(m.content, a.content) AS content,
			p.sender AS sender,
			p.opened_at AS opened_at
		FROM pending_request AS p
		LEFT JOIN messages AS m ON m.id = p.message_id
		LEFT JOIN messages_archive AS a ON a.id = p.message_id
		WHERE p.request_id = $request_id AND p.recipient = $recipient AND p.request_kind = 'incident'
	`),

    openIncidentRequest: db.prepare(`
		INSERT INTO pending_request (
			request_id, recipient, sender, opened_at, expires_at, message_id, fanout, request_kind
		)
		VALUES ($request_id, $recipient, $sender, $opened_at, NULL, $message_id, $fanout, 'incident')
		ON CONFLICT(request_id, recipient) DO UPDATE SET
			expires_at = CASE WHEN pending_request.request_kind = 'incident' THEN pending_request.expires_at END,
			request_kind = 'incident',
			message_id = excluded.message_id
	`),

    /** 29289 - settling an incident ball retires the wake eligibility of every edge already written for
     *  its identity, whoever settled it: the emitter's clear, an owner's evidenced manual close, or
     *  gc-expired retention (the call sits in `settlePendingRows`, the one function every closure goes
     *  through). The closing send writes its own row with `wakes_owner = 0`, but the OPEN edge that woke
     *  the owner keeps its flag, and the mailbox cursor can never advance past a row that is not attention
     *  (`noOpenIncidentAttentionPredicateSql`), so a FRESH inbox-wait re-woke on the spent edge forever -
     *  the sticky-wake busy loop (tribe inbox-wait returning woken in ~18 ms with empty attention).
     *  One ball, one live edge: settling retires them all. A clearing send stores `request = NULL`
     *  (`requestId` is nulled when `!incidentActive`), so this selects the open/repeat edges only.
     *  `wakes_owner` is NOT fixed at insert (the version-37 comment below): a settled-ball edge reads 0.
     *  An edge archived before its settlement keeps 1 in `messages_archive`, which is harmless because
     *  nothing that wakes reads the archive - the open edge's own row is what re-woke. */
    retireIncidentWakeFlags: db.prepare(`
		UPDATE messages SET wakes_owner = 0
		WHERE request = $request_id AND is_incident = 1 AND wakes_owner = 1
	`),

    /** Ball-tracker close: deletes pending_request rows for a given (request_id, recipient).
     *  In single-recipient and multi-target cases this matches one row; in broadcast cases
     *  with fanout='first' it deletes all rows for the request when ANY recipient replies. */
    closePendingRequest: db.prepare(`
		DELETE FROM pending_request WHERE request_id = $request_id AND recipient = $recipient
	`),

    /** Ball-tracker close-all: for fanout='first' on broadcast, deletes ALL rows on first reply. */
    closePendingRequestAll: db.prepare(`
		DELETE FROM pending_request WHERE request_id = $request_id
	`),

    /** Daemon-owned expiry-observation input. Deadline passage changes the
     *  row's read projection, never its active ownership. Exclude obligations
     *  whose durable edge is already present in either retention tier so an
     *  arbitrary number of later daemon operations cannot duplicate it. One edge
     *  per deadline (31092): a receipt that re-takes a passed ball sets a new due
     *  that alarms again, and an incident repoints its message on every tick, so
     *  the edge is keyed by the deadline, never by the message. */
    selectExpiredPendingRequests: db.prepare(`
		SELECT p.request_id, p.recipient, p.sender, p.opened_at, p.expires_at, p.message_id, p.fanout,
			COALESCE(m.summary, a.summary) AS summary
		FROM pending_request p
		LEFT JOIN messages m ON m.id = p.message_id
		LEFT JOIN messages_archive a ON a.id = p.message_id
		WHERE p.expires_at IS NOT NULL AND p.expires_at <= $now
			AND NOT EXISTS (
				SELECT 1
				FROM (
					SELECT ref, content FROM messages
					WHERE kind = 'event' AND type = 'event.ball.expired'
					UNION ALL
					SELECT ref, content FROM messages_archive
					WHERE kind = 'event' AND type = 'event.ball.expired'
				) expiry
				WHERE expiry.ref = p.request_id
					AND json_extract(expiry.content, '$.recipient') = p.recipient
					AND json_extract(expiry.content, '$.expires_at') = p.expires_at
			)
		ORDER BY p.opened_at, p.request_id, p.recipient
	`),

    /** Historical unanswered outcomes derive from the journal rather than a
     *  second tracker table. Deadline observations and terminal non-reply
     *  settlements are separate facts; the read fold preserves that distinction.
     *  UNION spans both retention tiers and deduplicates an interrupted archive.
     *
     *  34154 - read per type through the indexes that already exist instead of
     *  through `kind`. The kind-led form plans as
     *  `SEARCH messages USING INDEX idx_messages_kind_ts (kind=?)`, which scans
     *  every event row: 6.59 s for 156,408 facts on a 1.81 GB store. Per type it
     *  is 0.59 s for the identical rows, so a later edit that reshapes this
     *  query must keep the type leading or it falls back. */
    selectPendingOutcomeFactsByType: db.prepare(`
		SELECT id, type, content, ts FROM messages INDEXED BY idx_messages_type_ts
		WHERE type = 'event.ball.expired' AND kind = 'event'
		UNION
		SELECT id, type, content, ts FROM messages INDEXED BY idx_messages_type_ts
		WHERE type = 'event.ball.settled' AND kind = 'event'
		UNION
		SELECT id, type, content, ts FROM messages_archive INDEXED BY idx_messages_archive_event_type_ref_ts
		WHERE type = 'event.ball.expired' AND kind = 'event'
		UNION
		SELECT id, type, content, ts FROM messages_archive INDEXED BY idx_messages_archive_event_type_ref_ts
		WHERE type = 'event.ball.settled' AND kind = 'event'
		ORDER BY ts, id
	`),

    /** Same two outcome-fact types as `selectPendingOutcomeFactsByType` above, but
     *  scoped to one request by `ref`, resolving retained message aliases —
     *  the read behind a `closed: 0` ball
     *  result's cause (@ag/tribe/an-advertised-ball-owner-disappears-before-
     *  it-can-settle). A single miss must never pay for a scan of every ball
     *  ever settled, which is what reusing the unbounded statement above
     *  would cost. */
    selectPendingOutcomeFactsForRequest: db.prepare(`
		WITH request_ids(request_id, priority) AS (
			SELECT $request_id, 0
			UNION SELECT request, 1 FROM messages WHERE id = $request_id AND request IS NOT NULL
			UNION SELECT request, 1 FROM messages_archive WHERE id = $request_id AND request IS NOT NULL
		), outcomes AS (
			SELECT m.id, m.type, m.content, m.ts, r.priority FROM request_ids r
			CROSS JOIN messages m INDEXED BY idx_messages_event_type_ref_ts
			WHERE m.ref = r.request_id AND m.kind = 'event' AND m.type IN ('event.ball.expired', 'event.ball.settled')
			UNION
			SELECT m.id, m.type, m.content, m.ts, r.priority FROM request_ids r
			CROSS JOIN messages_archive m INDEXED BY idx_messages_archive_event_type_ref_ts
			WHERE m.ref = r.request_id AND m.kind = 'event' AND m.type IN ('event.ball.expired', 'event.ball.settled')
		)
		SELECT id, type, content, ts FROM outcomes
		WHERE priority = (SELECT MIN(priority) FROM outcomes)
		ORDER BY ts, id
	`),

    /** Newest `event.session.left` fact for one member id, across both
     *  retention tiers, by `ref` (@ag/tribe/tribe-membership-projection-
     *  counts-permanent-history-as-degraded) — the read behind "did this
     *  durable launch end, or did it just lose its transport". The membership
     *  projection finishes a disconnected row only when this fact's `ts` is
     *  at or after the row's own `updated_at`; an older fact means the row
     *  kept changing (re-registered) after some earlier departure, which
     *  must stay `missing-transport`, never `finished`. */
    selectNewestSessionLeftFactLive: db.prepare(assertSingleStatement(NEWEST_SESSION_LEFT_FACT_LIVE_SQL)),

    /** The archived half of the same read. Split from one UNION so each tier is
     *  one index descent with LIMIT 1 and no temp b-tree over both sides;
     *  #43526 measured 17x the time and 7% more bytes for the merged form
     *  across 90,896 per-member calls. `readSessionLeftFact` takes the later of
     *  the two and prefers the live tier on an equal `ts`. */
    selectNewestSessionLeftFactArchived: db.prepare(assertSingleStatement(NEWEST_SESSION_LEFT_FACT_ARCHIVED_SQL)),

    /** Answers are already durable message facts. Keep responder identity so
     *  fanout=all closes only that owner's outcome while fanout=first closes
     *  the shared request for every snapshotted owner. */
    selectPendingReplyFacts: db.prepare(`
		SELECT sender, reply FROM messages
		WHERE kind = 'direct' AND reply IS NOT NULL
		UNION
		SELECT sender, reply FROM messages_archive
		WHERE kind = 'direct' AND reply IS NOT NULL
		ORDER BY reply, sender
	`),

    /** 33650: the owed view's outcome facts — every generation, both tiers, of
     *  the obligations whose payload request_id is in `$request_ids` (a JSON
     *  array). Same rows `selectPendingOutcomeFactsByType` returns for those
     *  ids; the caller narrows to its (request_id, recipient) identities. */
    selectPendingOutcomeFactsForRequestIds: db.prepare(
      assertSingleStatement(`
		WITH ids(request_id) AS (SELECT DISTINCT value FROM json_each($request_ids))
		SELECT m.id AS id, m.type AS type, m.content AS content, m.ts AS ts FROM ids
		CROSS JOIN messages m INDEXED BY idx_messages_ball_fact_request
		WHERE ${BALL_FACT_REQUEST_ID_SQL} = ids.request_id AND ${BALL_FACT_PREDICATE_SQL}
		UNION
		SELECT m.id AS id, m.type AS type, m.content AS content, m.ts AS ts FROM ids
		CROSS JOIN messages_archive m INDEXED BY idx_messages_archive_ball_fact_request
		WHERE ${BALL_FACT_REQUEST_ID_SQL} = ids.request_id AND ${BALL_FACT_PREDICATE_SQL}
		ORDER BY ts, id
	`),
    ),

    /** 33650: one ball outcome fact from the unassignable bucket (no usable
     *  payload request_id), either tier, or none. Every such fact fails the
     *  shared parser, so one row is enough to keep a scoped read loud; it is a
     *  seek on the NULL key of the identity index, never a history scan. */
    selectUnassignableBallOutcomeFact: db.prepare(
      assertSingleStatement(`
		SELECT id, type, content, ts FROM messages INDEXED BY idx_messages_ball_fact_request
		WHERE ${BALL_FACT_REQUEST_ID_SQL} IS NULL AND ${BALL_FACT_PREDICATE_SQL}
		UNION ALL
		SELECT id, type, content, ts FROM messages_archive INDEXED BY idx_messages_archive_ball_fact_request
		WHERE ${BALL_FACT_REQUEST_ID_SQL} IS NULL AND ${BALL_FACT_PREDICATE_SQL}
		LIMIT 1
	`),
    ),

    /** 33650: replies to the ids in `$reply_ids` (a JSON array: request ids and
     *  every generation's message id), both tiers. */
    selectPendingReplyFactsForIds: db.prepare(`
		WITH ids(reply) AS (SELECT DISTINCT value FROM json_each($reply_ids))
		SELECT m.sender AS sender, m.reply AS reply FROM ids
		CROSS JOIN messages m INDEXED BY idx_messages_direct_reply
		WHERE m.reply = ids.reply AND m.kind = 'direct' AND m.reply IS NOT NULL
		UNION
		SELECT m.sender AS sender, m.reply AS reply FROM ids
		CROSS JOIN messages_archive m INDEXED BY idx_messages_archive_direct_reply
		WHERE m.reply = ids.reply AND m.kind = 'direct' AND m.reply IS NOT NULL
		ORDER BY reply, sender
	`),

    /** Ball-tracker lookup: used when a reply arrives to decide whether this
     *  recipient's row is still active and whether fanout='first' closes all
     *  or fanout='all' closes only the replying recipient. */
    selectPendingForReplyRecipient: db.prepare(`
			SELECT request_id, fanout, expires_at, sender, request_kind, opened_at, message_id
			FROM pending_request
			WHERE recipient = $recipient
				AND (request_id = $reply_id OR message_id = $reply_id)
			ORDER BY CASE WHEN request_id = $reply_id THEN 0 ELSE 1 END
			LIMIT 1
		`),

    /** 31171 — resolves `{ request_id, requester }` for a direct settles-type
     *  (`response` / `verdict`) row whose `reply` or `ref` names an ordinary
     *  request that `$requester` opened with `$responder`, even after an earlier
     *  TAKING response settled and deleted the `pending_request` row. */
    selectCorrelatedRequestForResponse: db.prepare(assertSingleStatement(SELECT_CORRELATED_REQUEST_FOR_RESPONSE_SQL)),

    /** 27735 B: an owner's TAKING receipt re-sets its own ball's due; the guard keeps it the due that was checked. */
    updatePendingDue: db.prepare(`
			UPDATE pending_request
			SET expires_at = $expires_at
			WHERE request_id = $request_id AND recipient = $recipient AND expires_at IS $previous_expires_at
		`),

    /** Exact persisted discriminator for recipient-side close authority. */
    selectPendingKindForRecipient: db.prepare(`
		SELECT request_kind
		FROM pending_request
		WHERE recipient = $recipient AND request_id = $request_id
		LIMIT 1
	`),

    /** Full evidence for one exact owner row before a non-reply settlement. */
    selectPendingSettlementForRecipient: db.prepare(`
		SELECT p.request_id, p.recipient, p.sender, p.opened_at, p.expires_at, p.message_id, p.fanout,
			p.request_kind,
			COALESCE(m.summary, a.summary) AS summary
		FROM pending_request p
		LEFT JOIN messages m ON m.id = p.message_id
		LEFT JOIN messages_archive a ON a.id = p.message_id
		WHERE p.recipient = $recipient AND p.request_id = $request_id
		LIMIT 1
	`),

    /** Full evidence for every owner of a semantic request before a shared
     *  non-reply settlement such as incident clear. */
    selectPendingSettlementsForRequest: db.prepare(`
		SELECT p.request_id, p.recipient, p.sender, p.opened_at, p.expires_at, p.message_id, p.fanout,
			p.request_kind,
			COALESCE(m.summary, a.summary) AS summary
		FROM pending_request p
		LEFT JOIN messages m ON m.id = p.message_id
		LEFT JOIN messages_archive a ON a.id = p.message_id
		WHERE p.request_id = $request_id
		ORDER BY p.recipient
	`),

    /** Full evidence for retention settlement. Selection precedes deletion so
     *  gc-expired records what was never answered, not merely a count. */
    selectPendingSettlementsBefore: db.prepare(`
		SELECT p.request_id, p.recipient, p.sender, p.opened_at, p.expires_at, p.message_id, p.fanout,
			p.request_kind,
			COALESCE(m.summary, a.summary) AS summary
		FROM pending_request p
		LEFT JOIN messages m ON m.id = p.message_id
		LEFT JOIN messages_archive a ON a.id = p.message_id
		WHERE p.opened_at < $cutoff
		ORDER BY p.opened_at, p.request_id, p.recipient
	`),

    selectPendingSettlementsForRecipientBefore: db.prepare(`
		SELECT p.request_id, p.recipient, p.sender, p.opened_at, p.expires_at, p.message_id, p.fanout,
			p.request_kind,
			COALESCE(m.summary, a.summary) AS summary
		FROM pending_request p
		LEFT JOIN messages m ON m.id = p.message_id
		LEFT JOIN messages_archive a ON a.id = p.message_id
		WHERE p.recipient = $recipient AND p.opened_at < $cutoff
		ORDER BY p.opened_at, p.request_id
	`),

    /** Ball-tracker query: open requests addressed to a particular recipient (the "owner"
     *  of the open ball). Sorted oldest-first so callers can act on the longest-pending. */
    // 25662: a watcher's open incidents by emitter, from the durable tracker, so a restart cannot lose a clear.
    selectOpenIncidentsByEmitter: db.prepare(`
		SELECT request_id, recipient FROM pending_request
		WHERE request_kind = 'incident' AND substr(request_id, 1, length($prefix)) = $prefix
		ORDER BY request_id, recipient
	`),
    selectPendingForRecipient: db.prepare(`
		SELECT p.request_id, p.recipient, p.sender, p.opened_at, p.expires_at, p.message_id, p.fanout,
			p.request_kind,
			COALESCE(m.summary, a.summary) AS summary
		FROM pending_request p
		LEFT JOIN messages m ON m.id = p.message_id
		LEFT JOIN messages_archive a ON a.id = p.message_id
		WHERE p.recipient = $recipient
		ORDER BY p.opened_at ASC
	`),

    /** Sender-side visibility reads the same custody rows, without changing owner counts. */
    selectPendingForSender: db.prepare(`
      SELECT p.request_id, p.recipient, p.sender, p.opened_at, p.expires_at, p.message_id, p.fanout,
        p.request_kind, COALESCE(m.summary, a.summary) AS summary
      FROM pending_request p
      LEFT JOIN messages m ON m.id = p.message_id
      LEFT JOIN messages_archive a ON a.id = p.message_id
      WHERE p.sender = $sender AND p.request_kind = 'request'
      ORDER BY p.opened_at ASC
    `),

    /** Open balls that still need an owner receipt. A later status ref marks
     *  the ball taken for attention only; the pending_request row remains the
     *  delivery/deadline authority until a structured reply settles it. */
    selectUntakenPendingForRecipient: db.prepare(
      assertSingleStatement(`
		SELECT p.request_id
		FROM pending_request p
		LEFT JOIN messages pending_message ON pending_message.id = p.message_id
		LEFT JOIN messages_archive pending_archive ON pending_archive.id = p.message_id
		WHERE p.recipient = $recipient
			AND ${untakenPendingBallPredicateSql("p", "COALESCE(pending_message.rowid, pending_archive.seq)")}
		ORDER BY p.opened_at ASC
	`),
    ),

    /** Cursor-independent status evidence for requests the caller sent OR owns.
     * Retention uses the same match; archive moves cannot hide these receipts. */
    getOpenRequestStatus: db.prepare(
      assertSingleStatement(`
      WITH caller_pending AS (
        SELECT p.*, COALESCE(m.rowid, a.seq) AS original_seq
        FROM pending_request p
        LEFT JOIN messages m ON m.id = p.message_id
        LEFT JOIN messages_archive a ON a.id = p.message_id
        WHERE p.request_kind != 'incident' AND (p.sender = $name OR p.recipient = $name)
      ), receipts AS (
        SELECT r.id, r.rowid AS seq FROM caller_pending p
        JOIN messages r INDEXED BY idx_messages_status_ref_retire ON ${takingStatusForOpenRequestMatchSql("r", "rowid", "p", "p.original_seq")}
        UNION
        SELECT r.id, r.seq FROM caller_pending p
        JOIN messages_archive r INDEXED BY idx_messages_archive_status_ref_retire ON ${takingStatusForOpenRequestMatchSql("r", "seq", "p", "p.original_seq")}
      ), availability AS (
        SELECT EXISTS(SELECT 1 FROM sessions WHERE name = $name)
          AND NOT EXISTS(SELECT 1 FROM caller_pending WHERE original_seq IS NULL) AS available
      )
      SELECT CASE WHEN available THEN (SELECT COUNT(*) FROM receipts) END AS open_request_status_count,
        CASE WHEN available THEN (SELECT MAX(seq) FROM receipts) END AS latest_open_request_status_seq
      FROM availability
    `),
    ),

    /** #33867: the newest message this seat sent, for the watch's sign-of-life
     * read. Index-only over idx_messages_sender_ts, live journal only: an absent
     * row means no send there, never that the seat never sent. */
    getOwnSendTs: db.prepare(
      assertSingleStatement(`SELECT ts FROM messages WHERE sender = $name ORDER BY ts DESC LIMIT 1`),
    ),

    /** Ref-filtered recovery for the receipts counted above. Materializing
     * matching requests before probing either retention tier keeps the archive
     * lookup indexed instead of scanning all retained statuses. */
    getOpenRequestStatusesForRefPrefix: db.prepare(
      assertSingleStatement(`
      WITH matched_pending AS MATERIALIZED (
        SELECT p.*, COALESCE(m.rowid, a.seq) AS original_seq
        FROM pending_request p
        LEFT JOIN messages m ON m.id = p.message_id
        LEFT JOIN messages_archive a ON a.id = p.message_id
        WHERE p.request_kind != 'incident'
          AND (substr(p.request_id, 1, length($prefix)) = $prefix
            OR substr(p.message_id, 1, length($prefix)) = $prefix)
      )
      SELECT r.id, r.type, r.sender, r.recipient, r.kind, r.content, r.bead_id, r.ref,
        r.ts AS ts, r.delivery, r.topic, r.room_id, r.request, r.reply, r.summary
      FROM matched_pending p CROSS JOIN messages r INDEXED BY idx_messages_status_ref_retire
      WHERE ${takingStatusForOpenRequestMatchSql("r", "rowid", "p", "p.original_seq")}
      UNION
      SELECT r.id, r.type, r.sender, r.recipient, r.kind, r.content, r.bead_id, r.ref,
        r.ts AS ts, r.delivery, r.topic, r.room_id, r.request, r.reply, r.summary
      FROM matched_pending p CROSS JOIN messages_archive r INDEXED BY idx_messages_archive_status_ref_retire
      WHERE ${takingStatusForOpenRequestMatchSql("r", "seq", "p", "p.original_seq")}
      ORDER BY ts DESC LIMIT $limit
    `),
    ),

    /** Full active pending surface for one owner. Unlike the attention query
     *  above, this deliberately joins question bodies in the same statement
     *  so snapshot cost does not grow by one query per ball. */
    selectPendingForRecipientWithContent: db.prepare(`
		SELECT p.request_id, p.recipient, p.sender, p.opened_at, p.expires_at, p.message_id, p.fanout,
			p.request_kind,
			CASE WHEN m.id IS NOT NULL THEN m.alarm ELSE a.alarm END AS alarm,
			COALESCE(m.summary, a.summary) AS summary,
			COALESCE(m.content, a.content) AS content
		FROM pending_request p
		LEFT JOIN messages m ON m.id = p.message_id
		LEFT JOIN messages_archive a ON a.id = p.message_id
		WHERE p.recipient = $recipient
		ORDER BY p.opened_at ASC
	`),

    /** Fleet attention projection: every open request grouped by its current
     *  recipient owner. This reads the existing tracker; it is not a second
     *  queue or ownership store. */
    selectAllPendingRequests: db.prepare(`
		SELECT p.request_id, p.recipient, p.sender, p.opened_at, p.expires_at, p.message_id, p.fanout,
			p.request_kind,
			COALESCE(m.summary, a.summary) AS summary
		FROM pending_request p
		LEFT JOIN messages m ON m.id = p.message_id
		LEFT JOIN messages_archive a ON a.id = p.message_id
		ORDER BY p.recipient ASC, p.opened_at ASC
	`),

    /** The tracker's own count of open ordinary requests, read independently
     *  of the projection above so health can name a projection that lost rows
     *  instead of reporting a smaller fleet. */
    countPendingRequests: db.prepare(`
		SELECT COUNT(*) AS n FROM pending_request WHERE request_kind = 'request'
	`),

    /** Full fleet-wide active pending surface. Health/attention consumers keep
     *  using selectAllPendingRequests above; only the explicit pending read
     *  pays to return bodies, and it does so in one bounded statement. */
    selectAllPendingRequestsWithContent: db.prepare(`
		SELECT p.request_id, p.recipient, p.sender, p.opened_at, p.expires_at, p.message_id, p.fanout,
			p.request_kind,
			COALESCE(m.id, a.id) AS backing_message_id,
			CASE WHEN m.id IS NOT NULL THEN m.incident_data ELSE a.incident_data END AS incident_data,
			CASE WHEN m.id IS NOT NULL THEN m.alarm ELSE a.alarm END AS alarm,
			COALESCE(m.summary, a.summary) AS summary,
			COALESCE(m.content, a.content) AS content
		FROM pending_request p
		LEFT JOIN messages m ON m.id = p.message_id
		LEFT JOIN messages_archive a ON a.id = p.message_id
		ORDER BY p.recipient ASC, p.opened_at ASC
	`),

    /** 27440 — the owner's latest durable TAKING receipt per open ball, so the
     *  health owner summary can bind a deadline and its receipt to the SAME
     *  oldest ball it reports an age for. Same match the close and retention
     *  paths use; an archived receipt still counts. */
    selectTakingReceiptsForOpenBalls: db.prepare(
      assertSingleStatement(takingReceiptsForOpenBallsSql("COALESCE(pending_message.rowid, pending_archive.seq)")),
    ),
    selectTakingReceiptsForPendingBalls: db.prepare(
      assertSingleStatement(takingReceiptsForOpenBallsSql("COALESCE(pending_message.rowid, pending_archive.seq, 0)")),
    ),

    /** Ball-tracker GC (@km/tribe/20008): delete pending rows opened before a
     *  cutoff. A ball that never got a reply (dead recipient, out-of-band close,
     *  bead-closed handoff) otherwise stays "open" forever and pollutes
     *  tribe.pending. Deletes only the ball-tracker row — message history is
     *  untouched. Global form drives the periodic cleanup. */
    gcStalePendingRequests: db.prepare("DELETE FROM pending_request WHERE opened_at < $cutoff"),

    /** Ball-tracker GC scoped to one recipient. `tribe.pending prune` deletes
     *  only the selected owner's balls older than the cutoff; fresh balls and
     *  other recipients are untouched. Authorization belongs to the handler. */
    gcStalePendingForRecipient: db.prepare(
      "DELETE FROM pending_request WHERE recipient = $recipient AND opened_at < $cutoff",
    ),

    // -------------------------------------------------------------------
    // Journal retention (retention.ts) — additive statements only. The
    // dynamic-length INSERT/DELETE ... WHERE id IN (...) batch operations
    // are built at call time in retention.ts (ids per batch vary), mirroring
    // reapStaleTransportRows's placeholder pattern above; only the
    // fixed-shape reads live here.
    // -------------------------------------------------------------------

    /** Archive-move batch candidates: live messages old enough to move to
     *  messages_archive, oldest-first, LIMIT-bounded so one committed batch
     *  never pays for a full-table pass. This is the selection behind BOTH
     *  movers: session.ts cleanupOldData's always-on seven-day drain (one
     *  atomic batch, continued cooperatively) and retention.ts's independent
     *  14-day sweep. */
    selectMessagesToArchiveBatch: db.prepare(
      assertSingleStatement(`
		SELECT rowid, id FROM messages AS m
		WHERE m.ts < $cutoff
			AND NOT (${protectedUnreadAttentionPredicateSql("m")})
		ORDER BY m.ts ASC, m.rowid ASC LIMIT $limit
	`),
    ),

    /** 21757 — the unread direct actionables an archive-move batch is about
     *  to take out of attention, grouped by recipient. selectAttention's
     *  untracked branch reads `messages` only, so moving such a row hides it
     *  from `actionable_unread` without any read having happened. Rows for
     *  recipients inside the live window never reach this query (the batch
     *  excludes them); rows for dormant recipients do, and retention records
     *  the loss in mailbox_prunes so the recipient is told on its next read.
     *  Built per batch because the id list varies; see retention.ts. */
    selectArchiveMoveAttentionLossSql: (placeholders: string): string => `
		SELECT m.recipient AS recipient, COUNT(*) AS lost, MAX(m.ts) AS before_ts
		FROM messages AS m
		WHERE m.id IN (${placeholders})
			AND ${unreadDirectActionablePredicateSql("m")}
		GROUP BY m.recipient
	`,

    /** 27889 — re-verify read for the cold-export delete: of the ids just
     *  exported and verified on disk, which are STILL eligible right now.
     *  A row can gain a pending_request or a TAKING receipt between the
     *  export select and the delete, so the delete removes the intersection,
     *  never the stale selection. Built per batch because the id list varies;
     *  see retention.ts. */
    selectArchiveRowsByIdsSql: (placeholders: string): string => `
		SELECT a.id
		FROM messages_archive a
		WHERE a.id IN (${placeholders})
			AND ${archiveDeleteEligiblePredicateSql("a", "?", "?")}
	`,

    upsertMailboxPrune: db.prepare(`
		INSERT INTO mailbox_prunes (recipient, pruned_count, pruned_before, recorded_at)
		VALUES ($recipient, $count, $before, $now)
		ON CONFLICT(recipient) DO UPDATE SET
			pruned_count = pruned_count + excluded.pruned_count,
			pruned_before = MAX(pruned_before, excluded.pruned_before),
			recorded_at = excluded.recorded_at
	`),
    selectMailboxPrune: db.prepare(
      "SELECT recipient, pruned_count, pruned_before, recorded_at FROM mailbox_prunes WHERE recipient = $recipient",
    ),
    deleteMailboxPrune: db.prepare("DELETE FROM mailbox_prunes WHERE recipient = $recipient"),

    /** Live-cursor floor, half 1: the oldest un-acknowledged actionable-
     *  attention position across every recipient that read its mailbox
     *  inside the retention live window ($live_cutoff = now - liveWindowMs,
     *  21757). A recipient that has not read in that window is dormant and
     *  does not hold the fleet-wide floor; its unread rows are archived by
     *  age with a prune notice (mailbox_prunes) instead. Before 21757 this
     *  was a bare MIN over every row, and retention.ts's own header named
     *  the cost: one dormant seat held the floor down for the whole fleet.
     *
     *  F3 (@cto 2026-10-11): `last_actionable_seq > 0` — a cursor that has
     *  NEVER advanced is not a position. `seq <= 0` admits no row, so one
     *  live recipient that had acknowledged nothing (measured: @probe/28571)
     *  held the fleet floor at 0 and voided retention fleet-wide for good.
     *  A recipient whose actionable rows are still unread is protected by
     *  the ARCHIVE-MOVE live rule, which keeps its unread direct actionables
     *  out of messages_archive in the first place.
     *
     *  Returns the floor AND the recipient who sets it (retention.ts logs
     *  that name when the floor excludes rows, so a reader stuck at a low
     *  NONZERO position is visible rather than silently voiding the
     *  promise); NO ROW (no live cursor has advanced, e.g. a fresh DB)
     *  contributes no constraint, which retention.ts treats as "unbounded". */
    selectMailboxCursorFloor: db.prepare(`
		SELECT last_actionable_seq AS floor,
		       recipient AS setter,
		       COALESCE(last_attention_read_at, updated_at) AS setter_read_at
		FROM mailbox_cursors
		WHERE COALESCE(last_attention_read_at, updated_at) >= $live_cutoff
		  AND last_actionable_seq > 0
		ORDER BY last_actionable_seq ASC
		LIMIT 1
	`),

    /** Live-cursor floor, half 2: the oldest ambient inbox-pull position
     *  recorded across every session row. mailbox_cursors alone only guards
     *  direct actionable messages (see health-cadence.ts's
     *  actionableLagQuery, scoped to kind='direct'); the ambient lag query
     *  there also counts broadcast rows (recipient = '*') against each
     *  session's own last_inbox_pull_seq, so retention takes the floor
     *  across both cursor families rather than mailbox_cursors alone. F3:
     *  same never-advanced rule as half 1 (`last_inbox_pull_seq > 0`), and
     *  it also returns the session that sets the floor. */
    selectSessionInboxCursorFloor: db.prepare(`
		SELECT last_inbox_pull_seq AS floor,
		       name AS setter,
		       MAX(updated_at, COALESCE(last_delivered_ts, 0)) AS setter_read_at
		FROM sessions
		WHERE MAX(updated_at, COALESCE(last_delivered_ts, 0)) >= $live_cutoff
		  AND last_inbox_pull_seq > 0
		ORDER BY last_inbox_pull_seq ASC
		LIMIT 1
	`),

    /** F3 (@cto 2026-10-11), the second diagnostic: the never-advanced (0)
     *  cursors the two floor statements above deliberately IGNORE, named so
     *  retention can log what it set aside. A floor that silently drops a
     *  reader is the same class of bug the floor-setter line fixes — the
     *  exclusion has to be attributable from the log without querying the
     *  DB. Bounded to one row per live zero cursor, LIMIT-guarded and ordered
     *  so the list is stable across ticks; `family` distinguishes the mailbox
     *  and session families and retention.ts prints both. LIMIT is 101 so the
     *  caller can tell a complete list from a truncated one. */
    selectLiveZeroCursors: db.prepare(`
		SELECT family, name FROM (
			SELECT 'mailbox' AS family, recipient AS name
			FROM mailbox_cursors
			WHERE COALESCE(last_attention_read_at, updated_at) >= $live_cutoff
			  AND last_actionable_seq = 0
			UNION ALL
			SELECT 'session' AS family, name
			FROM sessions
			WHERE MAX(updated_at, COALESCE(last_delivered_ts, 0)) >= $live_cutoff
			  AND last_inbox_pull_seq = 0
		)
		ORDER BY family, name
		LIMIT 101
	`),

    /** Archive-delete batch candidates: archived rows old enough under the
     *  (longer, independently configurable) delete window, at or below the
     *  live-cursor floor, and not evidence for an open ball. Both its question
     *  body and TAKING receipt remain durable until settlement, so a ball
     *  neither outlives its question nor silently becomes actionable again.
     *  Oldest-first, LIMIT-bounded.
     *  42308: oldest-first BY ts, so the walk is the idx_messages_archive_ts range (ts < $cutoff) and stops at its end.
     *  Ordered by seq it walked idx_messages_archive_seq testing ts on every table row, so whenever fewer rows were
     *  eligible than $limit (the 90-day backlog drained: 9569 rows, then 25) it read every archived row to the end
     *  of the index: 2.36M rows, about 1.6 GB and 26 s on the daemon's thread (2026-12-08 07:48 PST stall). */
    selectArchiveDeleteBatch: db.prepare(
      assertSingleStatement(`
		SELECT a.id, a.seq
		FROM messages_archive a
		WHERE ${archiveDeleteEligiblePredicateSql("a")}
		ORDER BY a.ts ASC, a.seq ASC
		LIMIT $limit
	`),
    ),

    /** 27889 — the cold export that MUST run before any delete: the SAME
     *  eligible rows as selectArchiveDeleteBatch, projected in full so the
     *  export file is a durable copy of exactly the bytes the delete is about
     *  to remove. A cited tribe id whose row is deleted without this copy
     *  becomes dangling evidence, so the two statements share one predicate
     *  and can never disagree. Oldest-first (by ts, as selectArchiveDeleteBatch, #42308), LIMIT-bounded. */
    selectArchiveRowsForExport: db.prepare(
      assertSingleStatement(`
		SELECT a.seq, ${MESSAGE_ARCHIVE_COLUMNS_ALIASED}, a.archived_at
		FROM messages_archive a
		WHERE ${archiveDeleteEligiblePredicateSql("a")}
		ORDER BY a.ts ASC, a.seq ASC
		LIMIT $limit
	`),
    ),

    /** Diagnostic companion to selectArchiveDeleteBatch: same age predicate,
     *  reports how many rows the cursor/open-ball rules are holding back so a
     *  disabled-by-exclusion or otherwise ineffective sweep is debuggable
     *  from its logged counts rather than silently doing nothing (NO SILENT
     *  ERRORS). Bounded to the ts<cutoff slice via idx_messages_archive_ts —
     *  not a full-table scan. */
    selectArchiveDeleteDiagnostics: db.prepare(
      assertSingleStatement(`
		SELECT
			COUNT(*) AS eligible_by_age,
			SUM(CASE WHEN a.seq > $cursor_floor THEN 1 ELSE 0 END) AS excluded_by_cursor,
			SUM(CASE WHEN EXISTS (SELECT 1 FROM pending_request p WHERE p.message_id = a.id)
				OR (${takingStatusProtectsOpenBallPredicateSql("a", "seq")}) THEN 1 ELSE 0 END) AS excluded_by_pending
		FROM messages_archive a
		WHERE a.ts < $cutoff
	`),
    ),

    allSessions: db.prepare(
      "SELECT id, name, role, domains, pid, cwd, project_id, claude_session_id, claude_session_name, identity_sid, principal_class, participant_grant, launch_id, launch_parent_pid, launch_parent_start_time, started_at, updated_at, filter_mode, filter_until, filter_mute, last_inbox_pull_seq, delivery, provider FROM sessions",
    ),

    messageHistory: db.prepare(`
		SELECT * FROM messages
		WHERE (sender = $name OR recipient = $name OR recipient = '*')
		AND kind != 'event'
		ORDER BY ts DESC
		LIMIT $limit
	`),

    checkNameTaken: db.prepare("SELECT id FROM sessions WHERE name = $name AND id != $session_id"),

    renameSession: db.prepare("UPDATE sessions SET name = $new_name, updated_at = $now WHERE id = $session_id"),

    getSessionsByLaunchId: db.prepare(
      "SELECT name, launch_parent_pid FROM sessions WHERE launch_id = $launch_id ORDER BY id",
    ),
    // Trust roster. Prepared once here rather than re-compiled per attention
    // read, which is where it used to live.
    sessionRoster: db.prepare("SELECT name, role FROM sessions"),
    // `substr(launch_id, 1, length($p)) = $p` wrapped the indexed column in a
    // function, so SQLite had to compute it for every row: a full scan of
    // `sessions` on every managed-inbox request, whose cost tracked the row
    // count the register/die leak was inflating. The half-open range
    // `$derived_prefix <= launch_id < $derived_prefix_upper` selects exactly
    // the same rows — every string with that prefix sorts inside it under
    // BINARY collation — while remaining a range scan idx_sessions_launch_id
    // can serve. See derivedLaunchPrefixUpperBound for the upper bound.
    getSessionsByProviderLaunchId: db.prepare(
      assertSingleStatement(
        "SELECT id, name, principal_class, participant_grant, launch_id, launch_parent_pid, updated_at, delivery, identity_sid FROM sessions " +
          "WHERE launch_id = $launch_id " +
          "OR (launch_id >= $derived_prefix AND launch_id < $derived_prefix_upper) " +
          // A verified session is keyed "<sid>@<gen>" (25074 3c-2b), and the managed launch id's provider part IS that
          // sid: the same index-served half-open range, over "<provider launch id>@".
          "OR (launch_id >= $verified_prefix AND launch_id < $verified_prefix_upper) ORDER BY id",
      ),
    ),
    insertTurnStartReceipt: db.prepare(`
      INSERT OR IGNORE INTO turn_start_receipts (
        session, launch_id, launch_parent_pid, controller_session_id,
        provider_session_id, provider_turn_id, started_at, received_at
      ) VALUES (
        $session, $launch_id, $launch_parent_pid, $controller_session_id,
        $provider_session_id, $provider_turn_id, $started_at, $received_at
      )
    `),
    getLatestTurnStartReceipt: db.prepare(`
      SELECT receipt_seq, session, launch_id, launch_parent_pid,
             controller_session_id, provider_session_id, provider_turn_id,
             started_at, received_at
      FROM turn_start_receipts
      WHERE session = $session
        AND launch_id = $launch_id
        AND launch_parent_pid = $launch_parent_pid
      ORDER BY receipt_seq DESC
      LIMIT 1
    `),
    // #38555 slice 3 (@cto 8c2f07eb): per-(recipient, message_id) read mark from a receipt-bearing id-fetch.
    upsertMessageRead: db.prepare(`
      INSERT INTO message_reads (recipient, message_id, read_at)
      VALUES ($recipient, $message_id, $read_at)
      ON CONFLICT (recipient, message_id) DO UPDATE SET
        read_at = MAX(message_reads.read_at, excluded.read_at)
    `),

    updateSessionMeta: db.prepare(`
		UPDATE sessions SET name = $name, role = $role, domains = $domains,
			account = COALESCE($account, account),
			provider = COALESCE($provider, provider),
			pid = COALESCE($pid, pid),
			cwd = COALESCE($cwd, cwd),
			updated_at = $now
		WHERE id = $id
	`),

    promoteSessionLaunchIdentity: db.prepare(`
		UPDATE sessions SET
			identity_token = COALESCE(identity_token, $identity_token),
			launch_id = $launch_id,
			launch_parent_pid = $launch_parent_pid,
			launch_parent_start_time = CASE WHEN launch_parent_pid IS $launch_parent_pid THEN launch_parent_start_time ELSE NULL END,
			updated_at = $now
		WHERE id = $id
			AND (
				(launch_id IS NULL AND launch_parent_pid IS NULL)
				OR (launch_id = $launch_id AND launch_parent_pid = $launch_parent_pid)
			)
	`),

    hasRecentMessage: db.prepare(`
		SELECT 1 FROM messages WHERE content LIKE $prefix || '%' AND ts > $since LIMIT 1
	`),

    // Atomic dedup: INSERT OR IGNORE — first session to claim a key wins, others get changes=0
    claimDedup: db.prepare("INSERT OR IGNORE INTO dedup (key, session_id, ts) VALUES ($key, $session_id, $ts)"),

    // Chief-silent watchdog / inbox.wait: one canonical count over unread
    // direct attention plus tracked actionable messages that still lack an
    // owner TAKING receipt. UNION makes a fresh direct request one row even
    // though it is represented by both the mailbox and its pending owner.
    getUnreadDms: db.prepare(
      assertSingleStatement(`
      SELECT
        COUNT(*) AS count,
        COALESCE(MIN(ts), 0) AS oldest_ts
      FROM (${unreadAttentionSql("$name")})
    `),
    ),

    /** Fleet-wide form of getUnreadDms for health. Keep this beside the
     * per-mailbox query so health cannot drift into counting pending-only
     * incidents or hiding tracked actionables behind an advanced cursor. */
    getAllUnreadDms: db.prepare(assertSingleStatement(GET_ALL_UNREAD_DMS_SQL)),

    /** Structural tail of the same actionable-mailbox projection. Await
     * supervisors use this cursor/id/type tuple to plan delivery without
     * copying message content across the control plane. */
    getLatestActionableAttention: db.prepare(
      assertSingleStatement(`
      SELECT rowid, id, type
      FROM (
        SELECT rowid, id, type
        FROM messages AS m
        WHERE m.recipient = $name
          AND m.kind = 'direct'
          AND m.sender != $name
          AND ${ATTENTION_PREDICATE_SQL}
          AND ${noOpenIncidentAttentionPredicateSql("m")}
          AND ${unretiredAttentionPredicateSql("m")}
          AND m.rowid > COALESCE((SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $name), 0)
        UNION ALL
        SELECT rowid, id, type
        FROM messages AS m
        WHERE m.recipient = '*'
          AND m.kind = 'broadcast'
          AND m.attention_required = 1
          AND m.sender != $name
          AND ${noOpenIncidentAttentionPredicateSql("m")}
          AND ${noExplicitReadPredicateSql("m", "$name")}
          AND m.rowid > ${broadcastAttentionCursorSql("$name")}
      )
      ORDER BY rowid DESC
      LIMIT 1
    `),
    ),

    /** One qualifying-tail predicate. Fresh waits request the cursor-aware
     * current tail; reconnecting chunks request the durable tail so a row
     * inserted and acknowledged between transports is still observed relative to
     * the logical wait baseline.
     *
     * #40468 (@cto ruling B): an untracked attention broadcast (#38796) is
     * durable attention, never wait-qualifying. It stays in `selectAttention`;
     * a broadcast that owns a ball for the seat qualifies through
     * `getLatestTrackedInboxWaitMessage`. Keeping the seek direct-only is what
     * keeps SQLite on one descending `LIMIT 1` index read
     * (`attention-scan-bounded.test.ts`). */
    getLatestInboxWaitMessage: db.prepare(
      assertSingleStatement(`
      SELECT NULLIF(
        COALESCE((
          SELECT m.rowid
          FROM messages AS m
          WHERE m.recipient = $name
            AND m.kind = 'direct'
              AND m.sender != $name
              AND ${noOpenIncidentAttentionPredicateSql("m")}
              AND ${unretiredAttentionPredicateSql("m")}
              AND (
                $unacknowledged_only = 0
                OR m.request IS NULL
                OR EXISTS (
                  SELECT 1 FROM pending_request AS p
                  WHERE p.request_id = m.request AND p.recipient = m.recipient
                )
              )
              AND (
                ${wakePredicateSql("m")}
                OR (
                  $include_correlated_replies = 1
                  AND type IN (${CORRELATED_REPLY_TYPES_SQL})
                  AND (
                    (
                      ((m.type = 'response' AND m.is_incident = 0) OR correlated_reply_requester = $name)
                      AND (
                        $unacknowledged_only = 0
                        OR m.request IS NOT NULL
                        OR NOT EXISTS (
                          SELECT 1
                          FROM messages AS r INDEXED BY idx_messages_recipient_kind
                          WHERE r.recipient = m.sender
                            AND r.kind = 'direct'
                            AND r.rowid > m.rowid
                            AND r.sender = $name
                        )
                      )
                    )
                    OR (
                      ${ATTENTION_PREDICATE_SQL}
                      AND ${refBoundOpenRequestPredicateSql("m.ref", "$name", "requester")}
                    )
                  )
                )
              )
              AND (
                $unacknowledged_only = 0
                OR m.rowid > COALESCE((SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $name), 0)
              )
          ORDER BY m.rowid DESC
          LIMIT 1
        ), 0),
        0
      ) AS rowid
    `),
    ),

    /** 29541/29543 — the seat that REQUESTED the open request ball this row's
     *  ref names, so the insert-driven JS path can answer the same question as
     *  the SQL wake arm instead of restating it. Built from the same row match,
     *  so the two halves cannot drift — and read FROM the inserted row, so the
     *  classification that insert just wrote decides it too: a row the
     *  classifier calls ambient cannot ride this arm — the same qualification
     *  the SQL wake arm now states. Only the requester rides along: the owner is
     *  never read, and a fanout-all ball has several, so carrying one would be a
     *  lie the moment someone read it. */
    selectRefBoundOpenRequest: db.prepare(
      assertSingleStatement(`
      SELECT (
        SELECT pending_request.sender
        FROM pending_request
        WHERE ${refBoundOpenRequestMatchSql("m.ref", "pending_request")}
        LIMIT 1
      ) AS requester
      FROM messages AS m
      WHERE m.rowid = $rowid
        AND m.ref IS NOT NULL
        AND ${ATTENTION_PREDICATE_SQL}
    `),
    ),

    /** 25662 row 17 — the row an inbox wait woke on, by the sequence its wake read. A tracked broadcast's sequence can
     *  name an archived row (TRACKED_ATTENTION_SEQUENCE_SQL), so the archive is read second. */
    selectInboxWaitWakeRow: db.prepare(`
      SELECT id, type, sender, summary, ts, request, reply, ref, correlated_reply_requester
      FROM (
        SELECT 0 AS source, id, type, sender, summary, ts, request, reply, ref, correlated_reply_requester
        FROM messages WHERE rowid = $seq
        UNION ALL
        SELECT 1 AS source, id, type, sender, summary, ts, request, reply, ref, correlated_reply_requester
        FROM messages_archive WHERE seq = $seq
      )
      ORDER BY source
      LIMIT 1
    `),

    getLatestTrackedInboxWaitMessage: db.prepare(
      assertSingleStatement(`
      SELECT MAX(${TRACKED_ATTENTION_SEQUENCE_SQL}) AS rowid
      ${TRACKED_ATTENTION_MESSAGE_JOIN_SQL}
      WHERE ${trackedAttentionPredicateSql()}
        AND COALESCE(m.sender, a.sender) != $name
        HAVING COUNT(*) > 0
    `),
    ),

    /** Exact OOB delivery envelope selected by the structural cursor. This is
     * read-only and remains launch/session constrained in the dispatcher; the
     * caller must present both cursor and message id so a racing tail cannot
     * substitute a different payload. */
    getActionableAttentionDelivery: db.prepare(
      assertSingleStatement(`
      SELECT rowid AS seq, id, type, sender, content, bead_id, ref,
             request, reply, ts
      FROM messages AS m
      WHERE m.rowid = $seq
        AND m.id = $id
        AND m.sender != $name
        AND ${noOpenIncidentAttentionPredicateSql("m")}
        AND (
          (
            m.recipient = $name
            AND m.kind = 'direct'
            AND ${ATTENTION_PREDICATE_SQL}
            AND ${unretiredAttentionPredicateSql("m")}
            AND m.rowid > COALESCE((SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $name), 0)
          )
          OR (
            m.recipient = '*'
            AND m.kind = 'broadcast'
            AND m.attention_required = 1
            AND ${noExplicitReadPredicateSql("m", "$name")}
            AND m.rowid > ${broadcastAttentionCursorSql("$name")}
          )
        )
      LIMIT 1
    `),
    ),

    getTrackedAttentionDelivery: db.prepare(
      assertSingleStatement(`
      SELECT ${TRACKED_ATTENTION_SEQUENCE_SQL} AS seq,
             COALESCE(m.id, a.id) AS id,
             COALESCE(m.type, a.type) AS type,
             COALESCE(m.sender, a.sender) AS sender,
             COALESCE(m.content, a.content) AS content,
             COALESCE(m.bead_id, a.bead_id) AS bead_id,
             COALESCE(m.ref, a.ref) AS ref,
             COALESCE(m.request, a.request) AS request,
             COALESCE(m.reply, a.reply) AS reply,
             COALESCE(m.ts, a.ts) AS ts
      ${TRACKED_ATTENTION_MESSAGE_JOIN_SQL}
      WHERE ${trackedAttentionPredicateSql()}
        AND COALESCE(m.sender, a.sender) != $name
          AND ${TRACKED_ATTENTION_SEQUENCE_SQL} = $seq
        AND COALESCE(m.id, a.id) = $id
      LIMIT 1
    `),
    ),

    // Cleanup short-lived poll/event dedup entries. Launch takeover keys are
    // durable authority fences, not race-window suppression: expiring one
    // while an old adapter can still reconnect would let its inherited
    // takeover bit reclaim a deliberately superseded persona (21049).
    cleanupDedup: db.prepare("DELETE FROM dedup WHERE ts < $cutoff AND key NOT LIKE 'launch-takeover:%'"),

    /**
     * Both archive owners carry the same complete message column list on both sides.
     * Add new message columns to MESSAGE_ARCHIVE_COLUMNS as well as the schema.
     */
    archiveExpiredMessages: db.prepare(
      assertSingleStatement(`
		INSERT OR IGNORE INTO messages_archive (
			seq, ${MESSAGE_ARCHIVE_COLUMNS}, archived_at
		)
		SELECT
			rowid, ${MESSAGE_ARCHIVE_COLUMNS}, $archived_at
		FROM messages AS m
		WHERE m.ts < $cutoff
			AND NOT (${protectedUnreadAttentionPredicateSql("m")})
	`),
    ),

    /** Must carry exactly the archive statement's predicate: a row the
     *  archive skipped as protected but the delete took would be gone
     *  unarchived — worse than the 21757 defect this protection closes. */
    deleteExpiredMessages: db.prepare(
      assertSingleStatement(`
		DELETE FROM messages
		WHERE rowid IN (
			SELECT m.rowid FROM messages AS m
			WHERE m.ts < $cutoff
				AND NOT (${protectedUnreadAttentionPredicateSql("m")})
		)
	`),
    ),

    updateLastDelivered: db.prepare(
      "UPDATE sessions SET last_delivered_ts = $ts, last_delivered_seq = $seq, last_delivered_at = $at, updated_at = $ts WHERE id = $id",
    ),

    /** #43321: the socket wrote this direct row with its body. The first write stamps it; a later one never moves it. */
    markMessageDelivered: db.prepare(
      "UPDATE messages SET delivered_at = $at WHERE rowid = $rowid AND kind = 'direct' AND delivered_at IS NULL",
    ),

    getLastDelivered: db.prepare("SELECT last_delivered_ts, last_delivered_seq FROM sessions WHERE id = $id"),

    getMessageTailSeq: db.prepare("SELECT COALESCE(MAX(rowid), 0) AS seq FROM messages"),

    /** Highest durable journal sequence across both retention tiers. Attention
     * drains use this bound because an owned open ball can outlive its hot
     * message row. Ambient delivery continues to use the live-table tail. */
    getAttentionTailSeq: db.prepare(`
      SELECT MAX(
        COALESCE((SELECT MAX(rowid) FROM messages), 0),
        COALESCE((SELECT MAX(seq) FROM messages_archive), 0)
      ) AS seq
    `),

    // #42902: a reset moves the delivered seq without writing to the socket, so it clears the delivery time: an own
    // reply below the new seq waits for a real delivery before a turn boundary can retire it.
    resetSessionDeliveryOffsets: db.prepare(`
      UPDATE sessions
      SET
        last_delivered_ts = $ts,
        last_delivered_seq = $seq,
        last_delivered_at = NULL,
        last_inbox_pull_seq = $seq,
        updated_at = $ts
      WHERE id = $id
    `),

    // ---------------- km-tribe.event-classification ----------------

    /** Pull pending inbox rows for a session — push + pull rows whose rowid
     *  exceeds the session's pull cursor and whose recipient matches.
     *
     *  The session's stored subscription (`tribe.filter`) is applied HERE, in
     *  SQL, and this is the only place it can do any good: `shouldDeliver` in
     *  with-broadcast.ts gates the push wakeup, and 62 of 63 sessions are
     *  `delivery=pull`. Before this predicate existed, `@cto` had `mode: focus`
     *  persisted on a pull session and it removed nothing — accepted, stored,
     *  inert (NO SILENT ERRORS class).
     *
     *  It must be a predicate rather than a post-query filter so the cursor
     *  passes over excluded rows the same way it already passes over
     *  `kind = 'event'`. A row this seat unsubscribed from was never owed to it,
     *  so skipping it is not the message loss that 19785 rejected for the
     *  per-call `topics` snapshot — that one filters rows the seat IS owed. */
    getInboxRows: db.prepare(
      assertSingleStatement(`
		SELECT m.id, m.rowid, m.type, m.sender, m.recipient, m.content, m.bead_id, m.ref, m.reply, m.ts,
			m.delivery, m.topic, m.room_id, m.summary, m.attention_required, m.wakes_owner, m.is_incident,
			m.sender_authority, m.session_id, m.request
		FROM messages AS m
		WHERE m.rowid > $since
			AND (m.recipient = $name OR m.recipient = '*')
			AND m.kind != 'event'
			AND m.sender != $name
			-- Legacy incident observations remain journal/tracker history, never inbox-waking rows.
			AND m.is_incident = 0
			AND (
				$filter_mode = 'ambient'
				-- Focus diets FLEET traffic, never your own mail. A row addressed
				-- to this seat by name stays fetchable in every mode: the point of
				-- the subscription is that not everyone needs to know everything,
				-- and a direct IS the right agent being told. Push may still skip
				-- the WAKEUP for a non-actionable direct (shouldDeliver's diet) —
				-- that is a different question from whether the row reached a socket,
				-- and the two paths are meant to differ here.
				OR ($filter_mode = 'focus' AND (m.recipient = $name OR m.type IN (${ACTIONABLE_TYPES_SQL}) OR (m.recipient = '*' AND m.kind = 'broadcast' AND m.attention_required = 1)))
				OR ($filter_mode = 'normal' AND (
					m.recipient = $name
					OR $filter_until IS NULL
					OR $filter_until <= $now
					OR (
						-- Malformed mute JSON falls through to "mute covers everything",
						-- matching safeJsonArray + the !muted branch of shouldDeliver.
						-- Without json_valid() SQLite would raise and take the whole
						-- drain down instead.
						json_valid(COALESCE($filter_mute, '[]'))
						AND json_array_length(COALESCE($filter_mute, '[]')) > 0
						AND (
							m.topic IS NULL
							OR NOT EXISTS (SELECT 1 FROM json_each($filter_mute) WHERE m.topic GLOB value)
						)
					)
				))
			)
			AND (
				NOT (m.recipient = $name AND m.kind = 'direct' AND (m.type IN (${ACTIONABLE_TYPES_SQL}) OR m.attention_required = 1))
				OR ${unretiredAttentionPredicateSql("m")}
			)
			AND (
				NOT (m.recipient = '*' AND m.kind = 'broadcast' AND m.attention_required = 1)
				OR ${noExplicitReadPredicateSql("m", "$name")}
			)
			AND NOT (
				m.recipient = $name
				AND m.kind = 'direct'
				AND (m.type IN (${ACTIONABLE_TYPES_SQL}) OR m.attention_required = 1)
				AND m.rowid <= COALESCE(
					(SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $name),
					0
				)
			)
			AND NOT (
				m.recipient = '*'
				AND m.kind = 'broadcast'
				AND m.attention_required = 1
				AND m.rowid <= ${broadcastAttentionCursorSql("$name")}
			)
		ORDER BY m.rowid ASC
		LIMIT $limit
	`),
    ),

    /**
     * Highest rowid in the journal, read BEFORE the inbox window so it can only
     * be conservative — anything inserted afterwards is greater and is picked up
     * on the next drain.
     *
     * A subscribed-away seat can have an entire window excluded by the predicate
     * above, which returns zero rows and would leave the cursor parked while the
     * excluded tail grows without bound — re-scanned on every fetch. When the
     * window comes back short, the tail is exhausted and the cursor may safely
     * jump to here. This is the same hot path that once cost 590k page reads.
     */
    getMaxMessageRowid: db.prepare("SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM messages"),

    /** Advance the per-session pull cursor — never decreases. */
    advanceInboxCursor: db.prepare(
      "UPDATE sessions SET last_inbox_pull_seq = MAX(last_inbox_pull_seq, $seq), updated_at = $now WHERE id = $id",
    ),

    /** Read-only fetch of the per-session pull cursor. */
    getInboxCursor: db.prepare("SELECT last_inbox_pull_seq FROM sessions WHERE id = $id"),

    /**
     * Presence heartbeat (@km/tribe/19784): every authenticated tool call
     * touches the caller's row, so `last_seen` on tribe.members means
     * "process spoke to the daemon recently" — send-only and empty-drain
     * sessions no longer read as idle (the 2026-06-10 false-idle class).
     */
    touchSessionPresence: db.prepare("UPDATE sessions SET updated_at = $now WHERE id = $id"),

    /**
     * 19442 undead reframe — durable attention mailbox, keyed by recipient
     * NAME (not session). `last_actionable_seq` is the compatibility name for
     * the highest attention rowid acknowledged for the mailbox.
     * Rename/rejoin/takeover retain it, and recovery reads the attention-only
     * view below instead of rewinding any session's ambient pull cursor (the
     * old rewind replayed every intervening ambient broadcast — the 97-row
     * transcript flood).
     */
    getMailboxCursor: db.prepare("SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $recipient"),

    /** Advance-only (MAX) upsert of a mailbox's acknowledged attention seq. */
    advanceMailboxCursor: db.prepare(`
      INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at)
      VALUES ($recipient, $seq, $now)
      ON CONFLICT(recipient) DO UPDATE SET
        last_actionable_seq = MAX(last_actionable_seq, $seq),
        updated_at = $now
    `),

    /** Record that the named mailbox owner received the canonical attention
     * projection. This receipt is independent of actionable acknowledgement:
     * empty reads and advance:false reads count, but never move the cursor. */
    touchMailboxAttentionRead: db.prepare(`
      INSERT INTO mailbox_cursors (recipient, last_actionable_seq, updated_at, last_attention_read_at)
      VALUES ($recipient, 0, $now, $now)
      ON CONFLICT(recipient) DO UPDATE SET
        last_attention_read_at = MAX(COALESCE(last_attention_read_at, 0), $now)
    `),

    /** The receipt above, read back by mailbox NAME for answer capability (24664). */
    getMailboxAttentionReadAt: db.prepare(
      "SELECT last_attention_read_at FROM mailbox_cursors WHERE recipient = $recipient",
    ),

    /**
     * The attention-only recovery view (19442, 21757): unacknowledged attention
     * rows owned by a mailbox, oldest first. `$upto` bounds the
     * scan to rows the ambient window will NOT return (rowid <= the session's
     * pull cursor) so default-drain injection never duplicates a window row.
     * NO age horizon — recovery is lossless by design; only a mailbox-cursor
     * acknowledgement retires a row from this view.
     */
    selectUnackedAttention: db.prepare(
      assertSingleStatement(`
      SELECT id, rowid, type, sender, recipient, content, bead_id, ref, reply, ts, delivery, topic, room_id, summary,
             attention_required, wakes_owner, is_incident, sender_authority, session_id, request
      FROM (
        SELECT id, rowid, type, sender, recipient, content, bead_id, ref, reply, ts, delivery, topic, room_id, summary,
               attention_required, wakes_owner, is_incident, sender_authority, session_id, request
        FROM messages AS m
        WHERE m.recipient = $name
          AND m.kind = 'direct'
          AND m.sender != $name
          -- 25662 P3 3: an unacknowledged incident edge is recovered too, so an edge a relay saw (receipt:false) is
          -- re-offered until the owner's own read acknowledges it, otherwise every fresh inbox-wait would wake on it.
          AND (m.type IN (${ACTIONABLE_TYPES_SQL}) OR m.attention_required = 1 OR m.wakes_owner = 1)
          AND (m.wakes_owner = 1 OR ${noOpenIncidentAttentionPredicateSql("m")})
          AND ${unretiredAttentionPredicateSql("m")}
          AND m.rowid > COALESCE((SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $name), 0)
          AND m.rowid <= $upto
          AND NOT (${actedSinceDeliverySql("rowid")})
        UNION ALL
        SELECT id, rowid, type, sender, recipient, content, bead_id, ref, reply, ts, delivery, topic, room_id, summary,
               attention_required, wakes_owner, is_incident, sender_authority, session_id, request
        FROM messages AS m
        WHERE m.recipient = '*'
          AND m.kind = 'broadcast'
          AND m.attention_required = 1
          AND m.sender != $name
          AND ${noOpenIncidentAttentionPredicateSql("m")}
          AND ${noExplicitReadPredicateSql("m", "$name")}
          AND m.rowid > ${broadcastAttentionCursorSql("$name")}
          AND m.rowid <= $upto
          AND NOT (${actedSinceDeliverySql("rowid")})
      )
      ORDER BY rowid ASC
      LIMIT $limit
    `),
    ),

    /**
     * 31840 — the OLDEST unread attention row at or below `$upto` that this
     * read did NOT return (`$returned` is the ids it returned). The mailbox
     * cursor is a high-water mark, so acknowledging `$upto` retires every row
     * beneath it; a read whose selection was narrowed (`from`/`to`/`with`) or
     * whose returned set omitted eligible mail would retire mail the caller
     * never received. The caller applies its trust filter before choosing the
     * oldest skipped row; an empty eligible set permits the whole prefix.
     */
    selectUnreturnedAttention: db.prepare(
      assertSingleStatement(`
      SELECT rowid, sender, topic
      FROM (
        SELECT m.rowid, m.sender, m.topic
        FROM messages AS m
        WHERE m.recipient = $name
          AND m.kind = 'direct'
          AND m.sender != $name
          AND (m.type IN (${ACTIONABLE_TYPES_SQL}) OR m.attention_required = 1 OR m.wakes_owner = 1)
          AND (m.wakes_owner = 1 OR ${noOpenIncidentAttentionPredicateSql("m")})
          AND ${unretiredAttentionPredicateSql("m")}
          AND m.rowid > COALESCE((SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $name), 0)
          AND m.rowid <= $upto
          AND NOT (${actedSinceDeliverySql("rowid")})
          AND m.id NOT IN (SELECT value FROM json_each($returned))
        UNION ALL
        SELECT m.rowid, m.sender, m.topic
        FROM messages AS m
        WHERE m.recipient = '*'
          AND m.kind = 'broadcast'
          AND m.attention_required = 1
          AND m.sender != $name
          AND ${noOpenIncidentAttentionPredicateSql("m")}
          AND ${noExplicitReadPredicateSql("m", "$name")}
          AND m.rowid > ${broadcastAttentionCursorSql("$name")}
          AND m.rowid <= $upto
          AND NOT (${actedSinceDeliverySql("rowid")})
          AND m.id NOT IN (SELECT value FROM json_each($returned))
      )
      ORDER BY rowid ASC
    `),
    ),

    /** 29327 - the tracker's own answer to "which balls are still open for
     *  this seat", read ONCE per attention projection so a row whose ball has
     *  closed renders settled instead of owed. A closed ball leaves no
     *  `pending_request` row at all (`closePendingRequest` DELETEs it), so
     *  absence from this set is the settlement evidence; the journal fact read
     *  below only names the settler. Read with LIMIT $limit = budget + 1 so the
     *  caller can DETECT the overflow and report an unavailable lookup rather
     *  than reading the surplus as "still owed". */
    selectOpenBallIdsForRecipient: db.prepare(
      assertSingleStatement(`
      SELECT request_id, message_id FROM pending_request INDEXED BY idx_pending_recipient
      WHERE recipient = $name
      LIMIT $limit
    `),
    ),

    /** 29969 / 27327 - prefix of balls this owner still owes. `substr` keeps `%`
     *  and `_` literal. LIMIT 9: one row is unique and `sendMessage` resolves it;
     *  2 to 8 rows are the named candidates; 9 means the list is truncated. */
    selectOpenBallIdsByPrefix: db.prepare(
      assertSingleStatement(`
      SELECT request_id FROM pending_request
      WHERE recipient = $name AND substr(request_id, 1, length($prefix)) = $prefix
      ORDER BY request_id
      LIMIT 9
    `),
    ),

    /** 31829 - prefix of balls whose settlement or deadline observation is already in
     *  the journal (or archive) after their `pending_request` row was deleted.
     *  Indexed range scan `[prefix, upper)` on `idx_messages_event_type_ref_ts` and
     *  `idx_messages_archive_event_type_ref_ts`; `substr` keeps `%` and `_` literal. */
    selectSettledBallIdsByPrefix: db.prepare(
      assertSingleStatement(`
      SELECT DISTINCT ref AS request_id FROM (
        SELECT ref FROM messages INDEXED BY idx_messages_event_type_ref_ts
        WHERE kind = 'event' AND type IN ('event.ball.settled', 'event.ball.expired')
          AND ref >= $prefix AND ref < $upper
        UNION
        SELECT ref FROM messages_archive INDEXED BY idx_messages_archive_event_type_ref_ts
        WHERE kind = 'event' AND type IN ('event.ball.settled', 'event.ball.expired')
          AND ref >= $prefix AND ref < $upper
      )
      WHERE substr(ref, 1, length($prefix)) = $prefix
      ORDER BY ref
      LIMIT 9
    `),
    ),

    /** 29327 - which of the ids a batch names still own an open ball, decided by
     *  the IDS ALONE (@cto verdict 2026-10-17, ruling 2, corrected against C1).
     *
     *  Not by `recipient = $name`, the way `selectOpenBallIdsForRecipient` above
     *  asks: a watch-role adapter is not a ball's recipient, so an owner-scoped
     *  read finds no row for work its target still owes and answers `settled`.
     *  And not by "the recipients these messages name" either: a `*` broadcast's
     *  ball is opened ONCE PER OWNER (`messaging.ts` inserts with `$recipient:
     *  owner`), so `p.recipient` is a seat and never `*`, and keying on the
     *  message's recipient misses every open broadcast ball the same way.
     *
     *  So the read asks about the identities themselves — the request ids the
     *  batch's messages name, and the message ids — through the two indexes those
     *  columns already have (the `pending_request` primary key and
     *  idx_pending_message_id). Same budget-plus-one over-run detection as above. */
    selectOpenBallIdsForMessageIds: db.prepare(
      assertSingleStatement(`
      WITH asked_request(request_id) AS (SELECT value FROM json_each($request_ids)),
           asked_message(message_id) AS (SELECT value FROM json_each($message_ids))
      SELECT p.request_id AS request_id, p.message_id AS message_id, p.recipient AS owner
      FROM pending_request p
      WHERE p.request_id IN (SELECT request_id FROM asked_request)
         OR p.message_id IN (SELECT message_id FROM asked_message)
      LIMIT $limit
    `),
    ),

    /** 29327 - the settlement facts naming who closed the balls of one batch,
     *  by ball id, through the same indexed read
     *  `selectPendingOutcomeFactsForRequest` uses (idx_messages_event_type_ref_ts).
     *  NAMING ONLY: the tracker's missing row has already decided that the ball
     *  is not owed, so a fact that is missing, malformed or archived away
     *  changes the name, never the obligation. */
    selectSettlementFactsForRequests: db.prepare(
      assertSingleStatement(`
      WITH closed(request_id) AS (SELECT value FROM json_each($request_ids))
      SELECT m.id AS id, m.type AS type, m.content AS content, m.ts AS ts
      FROM closed r CROSS JOIN messages m INDEXED BY idx_messages_event_type_ref_ts
      WHERE m.ref = r.request_id AND m.kind = 'event' AND m.type = 'event.ball.settled'
      UNION ALL
      SELECT m.id, m.type, m.content, m.ts
      FROM closed r CROSS JOIN messages_archive m INDEXED BY idx_messages_archive_event_type_ref_ts
      WHERE m.ref = r.request_id AND m.kind = 'event' AND m.type = 'event.ball.settled'
      ORDER BY ts, id
    `),
    ),

    /**
     * Read-only turn-attention view (17199, 21757): every unacknowledged
     * actionable direct, owned untaken tracked actionable message, plus newly classified direct
     * response for the recipient, independent of the ambient inbox window. The
     * normal fetch limit still bounds chronological `events`; this projection prevents a
     * later verdict/request/response from sitting behind that ambient page. It
     * reuses the recipient mailbox cursor — no second queue, cursor, or store.
     */
    selectAttention: db.prepare(
      assertSingleStatement(`
      SELECT id, rowid, type, sender, recipient, content, bead_id, ref, reply, ts, delivery, topic, room_id, summary,
             attention_required, is_incident, sender_authority, session_id, request
      FROM (
        SELECT id, rowid, type, sender, recipient, content, bead_id, ref, m.reply AS reply, ts, delivery, topic, room_id, summary,
               attention_required, is_incident, sender_authority, session_id, m.request AS request
        FROM messages AS m
        WHERE m.recipient = $name
          AND m.kind = 'direct'
          AND m.sender != $name
          AND (m.type IN (${ACTIONABLE_TYPES_SQL}) OR m.attention_required = 1)
          AND ${noOpenIncidentAttentionPredicateSql("m")}
          AND ${unretiredAttentionPredicateSql("m")}
          AND m.rowid > COALESCE((SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $name), 0)
          -- #38555: a row this seat was handed inline and acted after is handled (acted-after.ts).
          AND NOT (${actedSinceDeliverySql("rowid")})
        UNION
        SELECT id, rowid, type, sender, recipient, content, bead_id, ref, m.reply AS reply, ts, delivery, topic, room_id, summary,
               attention_required, is_incident, sender_authority, session_id, m.request AS request
        FROM messages AS m INDEXED BY idx_messages_broadcast_attention
        WHERE m.recipient = '*'
          AND m.kind = 'broadcast'
          AND m.attention_required = 1
          AND m.sender != $name
          AND ${noOpenIncidentAttentionPredicateSql("m")}
          AND ${noExplicitReadPredicateSql("m", "$name")}
          AND m.rowid > ${broadcastAttentionCursorSql("$name")}
          AND NOT (${actedSinceDeliverySql("rowid")})
        UNION
        SELECT ${TRACKED_ATTENTION_FETCH_COLUMNS_SQL}
        ${TRACKED_ATTENTION_MESSAGE_JOIN_SQL}
        WHERE ${trackedAttentionPredicateSql()}
          AND COALESCE(m.sender, a.sender) != $name
          )
      ORDER BY rowid ASC
    `),
    ),

    /** Count-only form of the recovery view — join/rename recovery reporting. */
    countUnackedAttention: db.prepare(
      assertSingleStatement(`
      SELECT COUNT(*) AS count
      FROM (
        SELECT m.id
        FROM messages AS m
        WHERE m.recipient = $name
          AND m.kind = 'direct'
          AND m.sender != $name
          AND (m.type IN (${ACTIONABLE_TYPES_SQL}) OR m.attention_required = 1)
          AND ${noOpenIncidentAttentionPredicateSql("m")}
          AND ${unretiredAttentionPredicateSql("m")}
          AND m.rowid > COALESCE((SELECT last_actionable_seq FROM mailbox_cursors WHERE recipient = $name), 0)
        UNION
        SELECT m.id
        FROM messages AS m INDEXED BY idx_messages_broadcast_attention
        WHERE m.recipient = '*'
          AND m.kind = 'broadcast'
          AND m.attention_required = 1
          AND m.sender != $name
          AND ${noOpenIncidentAttentionPredicateSql("m")}
          AND ${noExplicitReadPredicateSql("m", "$name")}
          AND m.rowid > ${broadcastAttentionCursorSql("$name")}
        UNION
        SELECT COALESCE(m.id, a.id) AS id
        ${TRACKED_ATTENTION_MESSAGE_JOIN_SQL}
        WHERE ${trackedAttentionPredicateSql()}
          AND COALESCE(m.sender, a.sender) != $name
          )
    `),
    ),

    /**
     * Apply a session's filter — single update covering persistent mode +
     * time-bounded mute + per-topic glob list. Replaces the old
     * setSessionMode / setSessionSnooze pair.
     *
     * Pass any field as null to clear that dimension: `$until = null` makes the
     * filter persistent, `$mute = null` silences everything (when a snooze is
     * active), `$mode = 'normal'` returns to default behavior.
     */
    setSessionFilter: db.prepare(
      "UPDATE sessions SET filter_mode = $mode, filter_until = $until, filter_mute = $mute, updated_at = $now WHERE id = $id",
    ),

    /** Read the session's current filter (mode + optional until + optional muted topics). */
    getSessionFilter: db.prepare("SELECT filter_mode, filter_until, filter_mute FROM sessions WHERE id = $id"),
  }
}
