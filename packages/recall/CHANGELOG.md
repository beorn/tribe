# Changelog

## 0.4.0 (2026-12-26)

### Changed — what commands printed leaves the index after 14 days

- It was more than half of what the index holds, and searches hardly ever needed old output. 14 days after its last word a conversation of Codex or Grok loses it; what was said and which commands were run stays until day 42, when only what was said does. The first index run afterwards takes out all that is older.
- The transcripts stay as they are. When a conversation goes on, the next run reads its files again and the output is back. While no file is known to hold it, it stays.
- A hit in such a conversation names its transcript (`wholeAt`), an answer that reaches further back than 14 days says what it can't find, and `recall index` names how many rows went.

### Changed — folders nobody may read take one line

- Folders that differ only in the number at their end are named once, as `name.*`. That no program could be asked for its folders now stands first: new conversations of all of them may be missing then.

### Removed — the written answer and the planner

- No command asks a model any more. A question with `--since` or `--project` handed its hits to one and printed the summary it wrote; now it prints the hits. `--agent` had a model split the question into several searches first.
- Gone with them: `--agent`, `--debug-plan`, `--round2`, `--max-rounds`, `--plan-timeout`, `--no-speculative-synth`, `--allow-metered` and `--timeout`. A call with one of them ends with exit 2 and says what to use instead. `RECALL_AGENT`, `RECALL_AGENT_TRACE` and `TRIBE_LLM_DIR` are no longer read.
- In `--json`: `synthesis`, `synthesisFailure`, `trace` and the cost fields. `results`, `provenance` and `skipped` stay as they were.
- `recall status --bench` runs its four searches and no model.
- For programs: `recallAgent`, `synthesizeResults`, `raceLlmModels`, `BUDGETED_MODEL_IDS`, `writeTrace`, the exports `./lib/agent` and `./lib/llm-backend`, and `raw`, `timeout`, `allowMetered` and `deps` in `RecallOptions`.

### Removed — the search by meaning and `recall export`

- Beside the search by words, a question with `--since` or `--project` could load a small language model and compare issues by meaning. It knew 4,251 of 34,275 documents, every index run had up to four minutes set aside for it, and of the 27 answers it took part in within two weeks 21 got something new from it. Gone with it: `index --vault-seed-qmd`, the block "Vault Semantic" in `recall status`, `vaultSemantic` and `timing.lexicalMs` in `--json` (`timing.searchMs` says the same now), and the packages `@tobilu/qmd` and `node-llama-cpp`.
- `recall export` wrote conversations as Markdown for qmd, which nothing reads any more. Files it wrote stay. Gone with it: `analyzeQuality` and `scanChats`.
- The index's tables `vault_doc_embed` and `vault_embed_generation` are no longer made or read. An index that has them works as before; `DROP TABLE` frees the room.

### Changed — a conversation that grew gets only its new rows

- Each reading of a longer Codex, Grok or agy conversation deleted all its rows and stored all again. Rows that are there now stay, and only missing ones are written; where a file was rewritten in the middle, everything from there on is stored anew.
- The same for a Claude transcript that is read whole again, because it was changed in the middle, got shorter, or only got a new modification time. Until now each of these deleted and stored the whole conversation.
- A conversation of `codex` that lay under its plain id and is now there once per account could stay under the plain id too, and was found twice.
- Rows that stay get today's masking of keys as well.
- The messages around a hit are found by their order in the conversation, so rows of others stored in between no longer push them out.

### Fixed — `recall status` took over a minute

- "Active Now" and "Today's Activity" each went through every conversation ever held to find the messages of the last minutes or the last day. Both ask by time first now: the report takes under 3 s instead of more than 50, with the same rows.

### Fixed — a question inside one conversation read every match of all the others

- `recall --session <id>` looked whose each match is by reading its message: 22 s for a common word, up to a minute with a cold disk. It now asks for the conversation's own row numbers first; the same questions take 1 to 7 s. The option that added a conversation's helpers had no user and is gone.
- With `--question`, `--response` or `-p` an index without SQLite's statistics looked the words up again for every message. They are looked up once now.
- `recall sessions <id>` counted a message with the sign U+2028 or U+2029 in it as broken.

### Fixed — a search no longer reads waiting agents' transcripts again

- A waiting Claude session renews its transcript's date every hour. The search took that for new content, read the whole file again and ran into its 10-second limit before it reached what was new. A transcript that didn't grow is now left to the index run.

### Fixed — an id was found only where it stood at the same length

- A commit id has 7 characters in one place, 11 in another and 40 in a third, and a question matched only its own length. Its first 7 characters now find it at every length, in issues, documents and conversations.

### Changed — a search no longer starts `ag` once for every changed Codex or Grok conversation

- The conversation asked for (or the newest) still gets its own start, so it's in first. All others share one; only one that `ag` has shortened since takes another.

### Fixed — a Claude message with the sign U+2028 or U+2029 in it was lost

- The index took such a record for two broken lines and skipped it. A transcript read before gets the message when it's next read whole.

### Fixed — what a Codex agent said and ran shortly before its transcript was shortened

- When `ag` shortens a Codex transcript it lays the whole file beside it (`archive-rollout-….jsonl`). The index now reads the whole files made since its last reading first, then the shortened one. Until now everything written between that reading and the shortening was missing.
- A text with a key in it is no longer stored a second time when a shortened transcript is read again.

### Fixed — a sign-in cookie in code is hidden too

- A value of 43 signs behind a name ending in `session` or `cookie`, as in `const session = "…"` or `A_SESSION=…`, and one in a browser's cookie list written over several lines. Rows indexed earlier still hold theirs, but nothing prints them any more.

### Changed — an answer names what it doesn't search of newer Codex agents

- What tools answered Claude agents was never in the index, so an error only a tool printed isn't found. Answers from conversations now say so, and `--grep`, which reads Claude's own files, finds it.
- `ag` doesn't hand over calls of type `custom_tool_call` yet, so what those agents ran, changed and sent isn't in the index. Answers from conversations say so, in `--json` as `provenanceDetail.leftOut.partsNotRead`.

### Changed — after 42 days the index keeps what was said in a conversation instead of dropping it

- What people and agents wrote stays; commands, their output and the texts that programs write in a person's place go. A hit names the transcript that holds the rest, in `--json` as `wholeAt`. The README has the details under "How far back the index reaches".
- A conversation whose transcript is gone from the disk stays in the index, whole. Until now two index runs in a row that didn't find the file deleted it. `recall index` names such conversations.
- Transcripts of agents that were taken out are read in `~/.claude/retired-agents`.
- An answer to a question that reaches further back than a program's oldest conversation names that conversation's day, in `--json` as `provenanceDetail.leftOut.goesBackTo`; `recall index` names it for each program.
- With the deletion go `--allow-large-prune`, `RECALL_ALLOW_LARGE_PRUNE`, exit 5 of `recall index` and, from the package's main export, `RECALL_INDEX_PRUNE_REFUSED_EXIT`.

### Removed — the daily and weekly summaries

- `recall summarize`, `weekly`, `show` and `remember` are gone. The four words are plain search words now: `recall summarize` searches for "summarize". Summaries already written stay on disk; recall writes no new ones.
- With them go `tribe-recall/lib/summarize-session` and, from the package's main export, `remember`, `RememberOptions`, `RememberResult` and `extractTranscriptMessages`.
- `recall status` no longer reports on daily notes; `hookConfig` in its JSON loses `rememberHookConfigured`.
- `tribe-recall/lib/llm-backend` loses `resolveAvailableCheapModel`, `CheapModelResolution`, `CheapModelSelectionOrder` and the `order` option of which now always takes the registry's order. A backend no longer has to export `getCheapModel`.

## 0.3.0 (2026-12-26)

### Removed — the automatic search before each prompt

- `tribe hook prompt` no longer searches and no longer adds anything to what the agent reads. It wasn't installed any more; an old line in Claude Code's settings lets the prompt through and tells the person, not the agent, that it is retired. `tribe install` takes that line out.
- With it go `tribe-recall/prompt-filter`, `tribe-recall/lib/inject-core`, `hookRecall`, `HookResult`, `cmdHook`, `ensureProjectSourcesIndexed` and the daemon's alarm on that hook's duration. The `session-start`, `session-end` and `pre-compact` hooks are unchanged.
- `recall status` no longer asks for a prompt hook; `hookConfig` in its JSON loses `userPromptSubmitConfigured` and `recallHookConfigured`.
- That hook also renewed, at each prompt, the note that tells `recall` which session is asking. The note is now written once, at session start, and counts for two hours. After that, without `CLAUDE_SESSION_ID`, `recall` takes the newest transcript of the folder.

### BREAKING — `KM_VAULT_DB` no longer binds the vault (25149 row 35)

- `--vault-db <path>` is the only binding. An inherited `KM_VAULT_DB` is ignored; a caller that relied on it passes `--vault-db` instead. Measured before removal: no launcher set it, and 0 of 207 live agent processes carried it.

- The recall index report exits 4 (busy) and 5 (ledgered skips) are exported from the runtime and shared with CLI help.

### Changed — keys and tokens stay out of the index and off the screen

- Whatever looks like a key, a token, a password or a private key is replaced by `«REDACTED:<kind>»` before it is indexed, printed, exported or handed to a model (`src/lib/keys.ts`). `files --restore` gives a file back without its keys. Rows indexed earlier still hold theirs until the index is rebuilt.
- GitHub's newer tokens are among them: the signed ones its apps get since 2026 (`ghs_<number>_<signed token>`) and the fine-grained personal ones (`github_pat_…`).

### Changed — the vault is bound only explicitly

- `recall --vault-db <path> <command|query…>` binds the km vault database for the whole call and outranks `KM_VAULT_DB`. It is a leading global option, so every command reads the same binding (`recall --vault-db X summarize`, `recall --vault-db X "some query"`, `recall --vault-db X --agent q`). `search` takes no `--vault-db` of its own. The flag refuses with exit 2 (a usage error), naming the fault, when it has no value, has an empty value (a failed `$(…)` substitution), or names a missing file. The `tribe hook` lines apply the same rule and exit 1. The tribe daemon, the bus, refuses an empty flag at startup, but a missing file boots with the vault REFUSED: its boot line and `tribe health` say so, `tribe.ask`, `tribe.plan` and `tribe.inject_delta` refuse naming the path, and one incident page goes to @chief until a restart finds the file.
- Recall no longer walks up from the cwd looking for `.km/state.db`. With nothing bound, search prints `vault: not bound (pass --vault-db)` on stderr instead of silently searching no vault.

## 0.2.0 (2026-04-27)

### Added — quality gate

- `src/lib/quality-gate.ts` — `analyzeQuality()` + `isAcceptable()` heuristics that reject corrupted session exports (stuck-loop ≥10× contiguous repeats, decayed-LLM short-sentence ratio + low stopword density, single 4/8/16-gram covering >20% of tokens). Adversarial fixtures in `tests/quality-gate.fixtures/` cover all three corruption classes plus a clean-good control.
- `src/lib/purge-corrupted.ts` — one-shot script scanning `~/Bear/Vault/raw/chats/` and reversibly quarantining corrupted docs to `chats-quarantine/` with `.reason` sidecars.

### Changed — `bun recall` defaults

- Pointer mode (LLM-synthesized narrative) is now the default. The legacy `--snippets` alias has been removed (use `--raw` for the raw FTS5 path).
- README updated to reflect the new default.

### Composes with

- `plugins/recall/src/qmd-export.ts` — index-time gate (rejects to `chats-rejected/` before qmd indexes) plus query-time backstop in `cmdHook()` (drops bad qmd hits silently). Cross-session contamination root-fix in `renderSessionMarkdown` (drops fragments whose `sessionId` differs from the file's primary `sessionId`).
- `@bearly/bg-recall` — uses `analyzeQuality` at the daemon's pre-scoring layer.

bead km-tribe.recall-quality-gate

## 0.1.0 (2026-04-17)

Initial extraction into a first-class package. The recall library was
previously spread across `vendor/bearly/tools/recall/` and
`vendor/bearly/tools/lib/history/`. Promoted to `@bearly/recall` at
`plugins/recall/` so `@bearly/lore` (the memory daemon) can depend on
it cleanly — matching the runtime relationship (lore builds on recall).

### Contents

- `src/lib/` — recall-specific: agent (LLM-driven multi-round search),
  plan (query planner), fanout (parallel FTS), context (project
  vocabulary for the planner), session-context (current-session brief),
  trace (agent-mode observability), hooks (UserPromptSubmit /
  SessionStart / SessionEnd), status (dashboard), sessions, files,
  summarize-beads / summarize-daily / summarize-session / summarize,
  search (CLI wrapper), format (render helpers), extract
- `src/history/` — core FTS library: search (BM25 + coverage rerank),
  synthesize (LLM race-of-N + remember), scanner (JSONL parse + hookRecall),
  db / db-schema / db-queries, formatters, indexer, project-sources,
  recall-shared, types
- `src/cli.ts` — the `bun recall` CLI (93 test files in `tests/history/`)
- `src/index.ts` — barrel export for consumers

### Verification

- 93/93 recall tests pass (was at `tests/history/*` before the move)
- 0 new TypeScript errors
- `bun vendor/bearly/tools/recall.ts` shim still works via `main` export

### Notes

- `private: true` at this version — published when the tribe family
  (tribe + lore + recall) is stable for ≥2 weeks.
- Consumed by `@bearly/lore` via workspace resolution (Bun `workspaces`).
- A thin 3-line shim at `vendor/bearly/tools/recall.ts` preserves the
  `~/.claude/settings.json` hook path (`bun vendor/bearly/tools/recall.ts session-start`).
