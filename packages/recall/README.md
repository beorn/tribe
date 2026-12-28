# tribe-recall

Search over issues, documents and past Claude Code sessions: FTS5-indexed, with LLM synthesis for conversations, and file recovery.

Ships with the tribe repository (`packages/recall`); the daemon lazy-loads it
for the memory verbs (`tribe.ask`, `tribe.brief`) and the
`tribe hook` handlers index sessions through it. LLM-backed features (synthesis,
planner) need `TRIBE_LLM_DIR` pointed at an external backend (see the
repo README); FTS search and file recovery work without one.

## CLI

```bash
bun packages/recall/src/cli.ts "query terms"
```

The `bun tools/recall.ts …` spellings below are the bearly-era host alias for
the same CLI; substitute `packages/recall/src/cli.ts` when running from this
repository.

## Modes

### Read an immutable index

`recall --snapshot /path/to/index.db search --raw --json -i m --since all -- "query"`
uses the existing indexed search against exactly that file. The leading selector
opens SQLite with `mode=ro&immutable=1`: it never initializes, migrates, refreshes,
or writes the index. Prepare a checkpointed copy first; an existing `-wal` or `-journal` sibling
or a schema version different from this Recall build is an error naming the file.
Provenance is `snapshot`, with the canonical path and stored `last_rebuild` (null
when missing), without a freshness judgment against the clock. Valid empty searches
return `results: []`, `total: 0`, exit 0; query rejection still reports degradation.

This selector supports raw or implied-raw indexed search only. Other commands,
regex, agent/synthesis mode and a simultaneous `--vault-db` are unavailable;
human output does not enrich results from the current live transcript.
`--since all` removes the lower time bound; omission retains the 30-day default,
and invalid window text remains an error. A stable snapshot does not establish
an evaluation's qrels or as-of correctness.

`--until <instant>` adds an inclusive upper bound inside indexed search, before
counting, ranking and either mode's candidate limit. Both bounds use the same
parser: `Nh`, `Nd`, `Nw`, `today`, `yesterday`, or an absolute
`YYYY-MM-DDTHH:mm:ss[.SSS]Z` / `YYYY-MM-DDTHH:mm:ss[.SSS]+HH:mm` instant.
Absolute instants require a zone and at most three fractional digits; missing
zones, finer precision, invalid calendar dates and reversed bounds are errors
naming the requested bound. `all` is only a lower bound. Library `untilTime`
values must be integer milliseconds, including signed values before 1970.

The CLI supports this bound for raw/implied-raw indexed JSON searches (and raw
snapshot output). Regex, agent/debug-plan, synthesis, bound-vault searches and
ordinary human message output with live-transcript enrichment refuse it by
name. Direct `recall()` calls must request raw indexed phases, exclude the live
session and leave the vault unbound. Numeric fanout bounds apply to message
and content candidates; the planner does not generate an upper bound.
The existing four-times raw window, copy collapse, rank and annotations are
unchanged. UUID representatives remain global: their selection subquery does
not apply the caller's time window. An upper bound does not guarantee a full
distinct page under eligible-copy pressure.

A plain question, `recall <question>`, prints the issues and documents that hold any of its words, best first: path, state, date, what replaced them, and the passage with the most of its words. No model takes part and no conversation is shown, so decoded prompt-injection or stuck-loop noise from a transcript can't reach the reader.

Conversations are searched when the call names a time (`-s 30d`), a project (`-p`) or a kind (`-i m`). With a time or a project, `recall` returns a **synthesized narrative** — the LLM digests raw FTS5 hits into a coherent summary that points to the original sessions. Issues carry no moment and no project, so such a search leaves them out. A plain question without a single hit goes on to conversations the same way.

The legacy snippet mode (raw FTS5 hits with surrounding text) is opt-in via `--raw` (alias `--snippets`). Power-user flags (`--question`, `--response`, `--tool`, `--session`, `--include`, `--grep`) also imply raw mode.

## Commands

```bash
# Search issues and documents (default)
bun tools/recall.ts "the question as it was asked"

# Search conversations of the last 30 days, summarized by an LLM
bun tools/recall.ts "query terms" -s 30d

# Raw FTS5 results (legacy snippet mode)
bun tools/recall.ts "query" --raw
bun tools/recall.ts "query" --snippets    # alias

# Build/rebuild FTS5 index
bun tools/recall.ts index [--incremental]

# Legacy compatibility flag: skip freshness classification
bun tools/recall.ts "query" --no-refresh

# Dashboard: activity + stats + index health
bun tools/recall.ts status

# List sessions or show details
bun tools/recall.ts sessions [id]

# List/search file writes
bun tools/recall.ts files [pattern]

# Recover file content
bun tools/recall.ts files --restore <file>

# Export quality-gated transcript markdown for qmd
bun tools/recall.ts export --all
bun tools/recall.ts export --catchup --hook
```

## qmd runtime and native ABI repair

Recall search is FTS-backed; qmd is pinned at `2.8.3` only for the transcript
export/index workflow. Its `better-sqlite3` 13 dependency ships native binaries
for the supported platforms. The package root trusts only the first-party
`tribe-recall` workspace package, excluding Bun's default trusted list: running
the SQLite build during a clean install requires an unavailable `node-gyp`.
The hh checkout exposes that exact qmd package through `tools/installed/qmd`;
it never falls back to an unmanaged global qmd cache.

The 2026-08-01 failure was a mixed-runtime install: the native addon had Bun's
embedded Node ABI while the qmd launcher used system Node. Repair the repo-owned
installation with one install/runtime pair, then verify the actual search seam:

```bash
bun install --force
qmd doctor
qmd search "<known term>"
```

After a Node or qmd upgrade, compare `process.versions.modules` in Node and Bun
instead of hard-coding an ABI number, rerun the install, and require the native
load plus isolated `qmd search` tests to pass. Do not repair this by installing
qmd globally: that recreates the cache/runtime ambiguity that caused the
incident.

## How it works

1. Claude Code session transcripts are indexed into a SQLite FTS5 database
2. Searches match against messages, tool calls, and file contents
3. LLM synthesis (optional) summarizes results into a coherent narrative
4. File recovery extracts written file contents from past sessions

### Keys and tokens

Whatever looks like a key, a token, a password or a private key is replaced by `«REDACTED:<kind>»` before it is indexed, and once more before anything is printed, exported or handed to a model, so a match read straight from a transcript is covered too. The one list of shapes is `src/lib/keys.ts`. The text around a key stays, and so do commit ids, checksums and message ids. What to know:

- `files --restore` gives a file back without its keys.
- Rows that an older version indexed still hold theirs in the index file until it is rebuilt; no command shows them.
- A password made of words can't be told from other words, and stays.
- A sign-in cookie is known by the word cookie on its line, by a name ending in `session`, or by curl's `-b`. In code, as in `const session = "…"` or `guestCookie: "…"`, the value counts only with 43 signs, which is how 32 random bytes are written. One that stands alone, in backticks, behind a type (`session: string = "…"`) or under another name (`C="…"`) stays.
- A private key of more than 64 KiB stays.
- Rows hidden later, in an index that already held them: SQLite may keep old bytes of them in the unused part of a page. No search reaches those, and a `VACUUM` or a new index takes them out.

### Query stopwords, all-stopword fallback, and context exclusions

`toFts5Query`, vault FTS (`vaultTerms`), and raw-probe token extraction share one 95-word query stopword set (`QUERY_STOPWORDS` / `isStopword` in `src/history/recall-shared.ts`).

- **Positive bare tokens**: `toFts5Query` strips stopwords in `QUERY_STOPWORDS` from unquoted positive tokens while keeping `"quoted phrases"`, `-term` (`NOT "term"`), and punctuation-only tokens (`""`), joining the remaining parts by space (implicit FTS5 `AND`). Code verbs and domain terms (`make`, `new`, `user`, `set`, `get`, `run`, `use`, `try`, `see`, `need`, `want`, `work`, `first`, `last`) are not in `QUERY_STOPWORDS` and remain searchable.
- **All-stopword fallback vs. vault `none`**: When stopword filtering leaves no positive content term and no quoted phrase (for example `"what is this?"` or `"what -bad"`), `toFts5Query` falls back to the literal query as written (`rawParts.join(" ")`), so message/content FTS and vault `as-written` queries run the literal query. By contrast, natural-language vault search (`searchVault` when the input does not contain explicit FTS syntax) strips `QUERY_STOPWORDS` via `vaultTerms` and reports `vaultQuery.form: "none"` with `terms: []` when no content terms remain.
- **Planner rare-vocabulary exclusions (`CONTEXT_STOPWORDS`)**: Query-planner rare-vocabulary extraction (`src/lib/context.ts`) combines `QUERY_STOPWORDS` (95 words) with a 55-word conversational/verb delta (`CONTEXT_STOPWORDS`, 150 words total — 38 more entries than the legacy 112-word list, including 20 words of length >= 3: `after`, `again`, `before`, `being`, `between`, `during`, `kind`, `name`, `other`, `perhaps`, `really`, `still`, `such`, `things`, `well`, `while`, `whom`, `whose`, `your`, `yours`).
- **Message rank tie-break**: Exact (`ftsSearchWithSnippet`) and hook (`hookMessageSearch`) message searches order by `ORDER BY rank, m.id ASC` so equal BM25 scores break ties deterministically by ascending message ID.

### How far back the index reaches

A conversation is indexed whole until 42 days after its last word. From then on the index keeps what was said in it: what people and agents wrote, the messages that came in while an agent worked, the last summary, and each goal once. Every call of a tool goes with its output: commands, and also messages an agent sent or fetched by a tool. So do the texts that programs write in a person's place (a skill's text, a wake line, project instructions); `src/history/said.ts` lists them. When the conversation goes on, the next index run reads it whole again.

A hit in such a conversation names the transcript that holds the rest, in `--json` as `wholeAt`. An answer to a question that reaches further back than 42 days (`--since 90d`, `--since all`) also says that only what was said is searched there, in `--json` as `provenanceDetail.leftOut.partsNotRead`, and since when the index holds conversations of a program that it doesn't hold for all of that time, as `provenanceDetail.leftOut.goesBackTo`.

While no file is known to hold the rest, a conversation stays whole in the index: its transcript is gone, can't be read or got shorter, or `ag` shortened it and a whole copy laid beside it is missing. `recall index` names these. Apart from that, a conversation leaves the index only if `~/.claude/.recall-ignore` names it.

`recall index --incremental` doesn't read a transcript older than 42 days that the index lacks; `recall index --full` does, but neither reads a thinned one again before it changes. Transcripts of agents that were taken out are read in `~/.claude/retired-agents`. Documents and issues have no age limit.

### Live index freshness — `RECALL_STALE_THRESHOLD`

The session hooks never write the index: run `recall index --incremental` outside them, for example on a schedule, so the index has one writer. An index older than the threshold reads as stale. A search first reads what was written to conversations since, for about 10 seconds at most, and names what it didn't get to. A transcript of the same size as at its last reading counts as unchanged there; the index run reads it again if its date moved. `--no-refresh` skips this reading.

- Default threshold: **cadence plus run time** (275m at the 4-hourly `recall-index` timer: 4h + 30m timeout + 5m slack). Hab's timer cadence is locked to `RECALL_INDEX_CADENCE` by `tools/hab-live-config.test.ts` (fragments cannot import this module). Slower or delayed rebuilds still report stale provenance.
- Override: `RECALL_STALE_THRESHOLD=10m` (or `1h`, `30s`, `500ms`, bare number = minutes).
- Legacy compatibility: `bun recall "query" --no-refresh` skips live-index freshness classification, reports `unknown` provenance, and exits 3. With `--snapshot`, provenance remains `snapshot` even with `--no-refresh`.

Every search result envelope includes top-level `provenance`: live-index searches report `complete`, `stale`, `partial`, `missing`, or `unknown`; immutable snapshot searches report `snapshot`. A `partial` answer means the index is inside its schedule window, but the query session's own refresh named a provider whose transcripts it could not read, or stopped short of its scope. An empty `partial` answer is unproven like `stale` (`results: null`, `total: null`, exit 3); a `partial` answer that found hits stays exit 0, since a hit it did find is a hit. Positive stale hits remain available but the command exits 3. A degraded empty JSON response uses `results: null` and `total: null`; human output labels the count `UNPROVEN`. A `complete` or `snapshot` empty response uses `results: []`, `total: 0`, and exit 0. Snapshot absence is scoped only to the selected file.

For the live index, the same threshold is the ONE freshness verdict: `recall status`'s `isStale` and `recall search`'s `provenance` are
both derived from it, by one judge over `index_meta.last_rebuild` (@ag/recall/27930) — they cannot disagree about one
index. A stale answer names the root and the window it judged: `provenanceDetail` on a search result, and
`indexHealth.freshness` on `recall status --json`
(`{ root, lastRebuild, ageMs, windowMs, windowSource, provenance }`).

## When to use

- Before debugging — check if prior sessions already diagnosed the problem
- Recovering file content from past sessions
- Finding what was discussed or decided about a topic
- Checking session activity and index health

## License

MIT
