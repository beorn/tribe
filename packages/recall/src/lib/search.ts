import { assertSingleStatement } from "@bearly/sqlite"
/**
 * Unified search command — FTS5 search with optional LLM synthesis, grep, and raw filters.
 */

import * as path from "path"
import { StringDecoder } from "node:string_decoder"
import { setImmediate } from "node:timers/promises"
import * as fs from "fs"
import { getDb, closeDb, getIndexMeta, getSnapshotPath, PROJECTS_DIR, type MessageSearchOptions } from "../history/db"
import {
  recall,
  suggestRetryTimeoutMs,
  type IndexProvenance,
  type RecallOptions,
  type RecallResult,
  type RecallSearchResult,
  type SynthesisDiagnostics,
} from "../history/recall"
import {
  DEFAULT_SYNTHESIS_TIMEOUT_MS,
  isStopword,
  nameInProject,
  type IndexProvenanceDetail,
  type RecallSkip,
} from "../history/recall-shared.ts"
import type { AgentRecallOptions, AgentRecallResult } from "./agent.ts"
import type { QueryPlan } from "./plan.ts"
import {
  asksForOld,
  refreshIndexBeforeRead,
  resolveSearchWindow,
  retrieveCandidates,
  searchLiveSession,
} from "../history/search"
import { refreshScope } from "../history/query-refresh"
import { bindVaultDb, getVaultDbPath, searchVault, vaultRootOf, type VaultMatch } from "../history/vault-fts.ts"
import { documentSearch, ftsPhrase, type DocumentHit } from "../history/db-queries.ts"
import { getGitLogs, searchCommits, type CommitSearch } from "../history/commits.ts"
import { WHOLE_AT_SQL } from "../history/said.ts"
import type { VaultSemanticSpans } from "../history/vault-semantic.ts"
import { findSessionFiles, extractTextContent, parseSessionPath } from "../history/indexer"
import type { ContentType, ContentRecord, MessageRecord, JsonlRecord } from "../history/types"
import {
  BOLD,
  RESET,
  DIM,
  CYAN,
  YELLOW,
  GREEN,
  RED,
  MAGENTA,
  parseInclude,
  formatTime,
  formatRelativeTime,
  displayProjectPath,
  formatSessionId,
  highlightMatch,
  groupBy,
} from "./format"

// ============================================================================
// Search options
// ============================================================================

export interface SearchOptions {
  allowMetered?: boolean
  raw?: boolean
  json?: boolean
  since?: string
  until?: string
  limit?: string
  timeout?: string
  project?: string
  grep?: boolean
  question?: boolean
  response?: boolean
  tool?: string
  session?: string
  include?: string
  agent?: boolean
  round2?: "auto" | "wider" | "deeper" | "off"
  maxRounds?: string
  debugPlan?: boolean
  planTimeout?: string
  /**
   * Commander maps --no-speculative-synth to speculativeSynth:false.
   * Default (undefined) = speculative synth enabled.
   */
  speculativeSynth?: boolean
  /**
   * Commander maps --no-refresh to refresh:false. Retained for compatibility:
   * it skips the read-only freshness classification and reports unknown provenance.
   */
  refresh?: boolean
}

/**
 * Default searches use global project scope (undefined) when no explicit
 * --project filter is supplied, so queries from any working directory (e.g.
 * /hh or /hh/dev) find transcripts across all project origins. An explicit
 * --project remains the narrower caller-owned session-history filter.
 */
export function resolveProjectScope(project: string | undefined, _cwd = process.cwd()): string | undefined {
  if (project !== undefined) return project.replace(/\*/g, "").trim() || undefined
  return undefined
}

// ============================================================================
// Read-only index provenance — see @i/20-search-and-memory/23189
// ============================================================================

import { hideKeys } from "./keys.ts"
import { describeFreshness, describeMs, judgeIndexFreshness, provenanceForRefreshCoverage } from "./staleness"
import { leftOutLines, leftOutOf } from "../history/left-out.ts"

/** Read `last_rebuild` index meta — returns null if missing, throws on DB access errors. */
function readLastRebuild(): string | null {
  // Read the meta off the SHARED getDb() singleton and leave it open — the
  // search that immediately follows reuses the same connection. Calling
  // `closeDb()` here was actively harmful: it tore down the app-wide singleton
  // on every search (a needless reconnect for a file DB) and destroyed the data
  // for an in-memory DB (`:memory:` lives in the connection, so closing it
  // wipes seeded rows before the search runs).
  const db = getDb()
  return getIndexMeta(db, "last_rebuild") ?? null
}

/** The call-line vault binding (`--vault-db`), for hosts that load this engine by path (25149 a3). */
export { bindVaultDb }

/**
 * The ONE freshness verdict for this process, judged by staleness.ts's
 * `judgeIndexFreshness` — the same call `recall status` makes, so search's
 * `provenance` and status's `isStale` are one verdict and not two opinions
 * (@ag/recall/27930). The verdict names the root it read and the window it
 * judged over; a caller attaches it as `provenanceDetail` so a stale answer
 * says what it judged.
 */
export function readIndexFreshness(options: { refresh?: boolean; since?: string }): IndexProvenanceDetail {
  const snapshot = getSnapshotPath()
  if (snapshot !== null) {
    // `refresh: null` says this read ran no refresh, rather than leaving an older recall's silence ambiguous (@cto
    // 2026-12-03). A query that did refresh overwrites it with the receipt's scope.
    return {
      provenance: "snapshot",
      path: snapshot,
      root: "index_meta.last_rebuild",
      lastRebuild: readLastRebuild(),
      ...leftOutOf(getDb()),
      refresh: null,
    }
  }
  const old = asksForOld(resolveSearchWindow(options.since))
  if (options.refresh === false) {
    // --no-refresh: this run deliberately did not classify the index, so there is
    // no window verdict to name. provenance stays "unknown" (unchanged contract).
    return { ...judgeIndexFreshness(null), ...leftOutOf(getDb(), old), provenance: "unknown", refresh: null }
  }
  try {
    return { ...judgeIndexFreshness(readLastRebuild()), ...leftOutOf(getDb(), old), refresh: null }
  } catch {
    return { ...judgeIndexFreshness(null), provenance: "unknown", refresh: null }
  }
}

/**
 * 33868 / 39347: "complete" means inside the declared schedule window (cadence plus run time, 275m at 4h + 30m timeout + 5m slack), not "through now".
 * Name the transcript index's rebuild time on complete text answers so an empty or short answer is never read as
 * "nothing happened since". Vault lexical search reads its own bound DB and is not covered by this stamp.
 */
function indexAgeLine(provenance: IndexProvenance, freshness?: IndexProvenanceDetail): string | null {
  if (provenance !== "complete" || freshness === undefined || freshness.provenance === "snapshot") return null
  if (freshness.ageMs === null) return null
  return `${DIM}  transcript index rebuilt ${freshness.lastRebuild} (${describeMs(freshness.ageMs)} ago, within its ${describeMs(freshness.windowMs)} schedule window); sessions after that may be absent${RESET}`
}

function printIndexAge(provenance: IndexProvenance, freshness?: IndexProvenanceDetail): void {
  const line = indexAgeLine(provenance, freshness)
  if (line !== null) console.log(line)
  if (freshness?.leftOut !== undefined) {
    for (const left of leftOutLines(freshness.leftOut, 3)) console.log(`${DIM}  ${left}${RESET}`)
  }
}

export function unprovenSuffix(provenance: IndexProvenance, freshness?: IndexProvenanceDetail): string {
  if (provenance === "complete") return ""
  if (freshness?.provenance === "snapshot") {
    return ` — snapshot ${freshness.path} (${freshness.root}: ${freshness.lastRebuild ?? "missing"})`
  }
  // #40868: a refresh that named unreadable providers, or stopped short, is never a bare "partial" label — say
  // which coverage gap the receipt reported, so the reader can tell it apart from index age.
  if (provenance === "partial") {
    const scope = freshness?.provenance === "partial" ? freshness.refresh : null
    // #41466: name each provider's own reason. A pass that hit its indexing cap is not an unreadable
    // transcript, and stamping both "unreadable" told the reader something the receipt never said.
    const byReason = new Map<string, string[]>()
    for (const partial of scope?.providerPartial ?? []) {
      const providers = byReason.get(partial.reason) ?? []
      providers.push(partial.provider)
      byReason.set(partial.reason, providers)
    }
    const named = Array.from(byReason, ([reason, providers]) => `${reason} (${providers.join(", ")})`)
    const stopped =
      scope?.stoppedBy === "cap"
        ? "the refresh reached its time cap"
        : scope?.stoppedBy === "busy"
          ? "another index writer held the index"
          : null
    if (stopped !== null) named.push(stopped)
    return ` — UNPROVEN (partial refresh${named.length === 0 ? "" : `: ${named.join("; ")}`})`
  }
  // Only a stale verdict carries the window clause: "missing"/"unknown" did not
  // judge a stamp against a window, so naming one there would invent a comparison.
  const judged = provenance === "stale" && freshness !== undefined ? `: ${describeFreshness(freshness)}` : ""
  return ` — UNPROVEN (${provenance} index${judged})`
}

function recallJsonEnvelope(
  result: RecallResult,
  searched: string,
): Omit<RecallResult, "results"> & { results: RecallSearchResult[] | null; searched?: string } {
  if (result.results.length > 0) return result
  const proven = result.provenance === "complete" || result.provenance === "snapshot"
  return { ...result, results: proven ? [] : null, searched }
}

function searchedWhere(
  types: readonly ContentType[],
  { since, project, commits }: { since: string | undefined; project: string | undefined; commits?: boolean },
): string {
  const names: Partial<Record<ContentType, string>> = { bead: "issues", doc: "documents", message: "conversations" }
  const window = since === undefined ? "last 30d" : `-s ${since}`
  const looked = types.map((type) => (type === "message" ? `conversations (${window})` : (names[type] ?? type)))
  if (commits) looked.push("commits")
  const leftOut = Object.entries(names).flatMap(([type, name]) => (types.includes(type as ContentType) ? [] : [name]))
  if (!commits && getGitLogs().length > 0) leftOut.push("commits")
  const folders = project === undefined ? "every folder" : `folders with "${project}" in their path`
  return `Searched: ${looked.join(", ")}; ${folders}.${leftOut.length === 0 ? "" : ` Left out: ${leftOut.join(", ")}.`}`
}

function searchedByRecall({ vaultDb, since, projectFilter }: RecallOptions, commits?: boolean): string {
  return searchedWhere([...(vaultDb == null ? [] : (["bead"] as const)), "doc", "message"], {
    since,
    project: projectFilter,
    commits,
  })
}

/** Search coverage and index freshness are separate: a cut remains useful but partial. */
function reportSearchSkips(result: RecallResult, json: boolean | undefined): void {
  if (!result.skipped?.length) return
  if (result.skipped.some((skip) => skip.kind === "query-rejected")) process.exitCode = 3
  if (!json) {
    for (const skip of result.skipped) console.log(`${YELLOW}⚠ ${skip.message}${RESET}`)
  }
}

/**
 * The leg's spans as the search prints them (CTO 3a638efb D1), after its line or its degradation. Kept here so the CLI
 * never loads the leg's module (and qmd) just to print.
 */
export function formatVaultSemanticSpans(spans: VaultSemanticSpans): string {
  const ms = (value: number) => Math.round(value)
  return (
    `ms: lexical ${ms(spans.lexicalMs)}, module ${ms(spans.moduleMs)}, ` +
    (spans.preLexical === null
      ? ""
      : `pre-lexical wait ${ms(spans.preLexical.waitMs)} (bound ${spans.preLexical.boundMs}, ` +
        `${spans.preLexical.hit ? "HIT: lexical started before the load was called" : "not hit"}), `) +
    `load ${ms(spans.loadMs)} (raw ${ms(spans.rawLoadMs)}), ` +
    `embed ${ms(spans.embedMs)}, scan ${ms(spans.scanMs)} (${spans.chunksScanned} chunks), ` +
    `merge ${ms(spans.mergeMs)}, total ${ms(spans.totalMs)}` +
    (spans.loadSteps.length === 0
      ? ""
      : `; load steps, ms from load start: ${spans.loadSteps
          .map(
            (s) =>
              `${s.step} ${ms(s.startMs)}-${s.endMs === null ? "unfinished" : ms(s.endMs)} ` + `(started ${s.started})`,
          )
          .join(", ")}`)
  )
}

/** The semantic leg's coverage, or its degradation: lexical vault hits are kept and the run exits 3. */
function reportVaultSemantic(result: RecallResult, json: boolean | undefined): void {
  const leg = result.vaultSemantic
  if (!leg) return
  if (leg.state === "degraded") {
    process.exitCode = 3
    if (!json) {
      console.log(`${YELLOW}⚠ vault semantic leg degraded, lexical vault hits kept: ${leg.cause}${RESET}`)
      if (leg.spans) console.error(`vault semantic: ${formatVaultSemanticSpans(leg.spans)}`)
    }
    return
  }
  if (!json && leg.coverage) {
    console.error(
      `vault semantic: generation ${leg.generation}, ${leg.coverage.embedded} of ${leg.coverage.documents} documents embedded, ${leg.added} added` +
        (leg.spans ? `; ${formatVaultSemanticSpans(leg.spans)}` : ""),
    )
  }
}

// ============================================================================
// Main search command
// ============================================================================

export async function cmdSearch(query: string | undefined, options: SearchOptions): Promise<void> {
  const {
    raw,
    json,
    since,
    limit: limitStr,
    timeout: timeoutStr,
    grep: regexMode,
    question,
    response,
    tool,
    session,
    include,
  } = options
  const project = resolveProjectScope(options.project)
  // Power-user flags imply raw mode.
  const indexedRaw = raw || !!question || !!response || !!tool || !!session || !!include

  if (options.until !== undefined) {
    resolveSearchWindow(since, options.until)
    if (!indexedRaw || regexMode || options.agent || options.debugPlan) {
      throw new Error("--until supports indexed raw search, not --grep, agent, debug-plan or synthesis")
    }
    if (getVaultDbPath() !== null) throw new Error("--until cannot search --vault-db rows without timestamps")
  }

  // Snapshot searches must not add live transcripts, vault rows, or model context.
  if (getSnapshotPath() !== null) {
    if (!indexedRaw || regexMode || options.agent || options.debugPlan || getVaultDbPath() !== null) {
      throw new Error(
        `Recall snapshot ${getSnapshotPath()} supports raw indexed search only; use --raw without --grep, --agent, --debug-plan or --vault-db`,
      )
    }
  }

  // Regex mode delegates to grep
  if (regexMode) {
    if (!query) {
      console.error("Regex mode requires a search pattern")
      process.exit(1)
    }
    const limit = limitStr ? parseInt(limitStr, 10) : 50
    const { sinceTime } = resolveSearchWindow(since)
    await cmdGrep(query, { project, limit, session, json, sinceTime })
    return
  }

  // The vault is bound only explicitly (25149): the CLI's leading --vault-db, resolved here once at the command
  // boundary into what every search below is handed (@cto 456e6e77). Nothing bound is said out loud, so an absent
  // vault never reads as "no vault hits".
  const vaultDb = getVaultDbPath()
  if (vaultDb === null) console.error("vault: not bound (pass --vault-db)")

  // Search is a read path: classify the index without starting index work.
  // Lifecycle hints and the host scheduler own incremental indexing cadence, and the read itself refreshes only the
  // transcripts its own roots gained (37777), so the verdict is judged again after the read where the index changed.
  const freshness = readIndexFreshness(options)
  const provenance = freshness.provenance
  if (provenance !== "complete" && provenance !== "snapshot") process.exitCode = 3

  // No query and no filters → show help
  if (!query && !question && !response && !tool && !since && !session) {
    console.error("Usage: recall <query> [options]")
    console.error("Run `recall --help` for all options.")
    process.exit(1)
  }

  let unanswered: Unanswered | null = null
  if (query !== undefined && !indexedRaw && isBareQuestion(options)) {
    const limit = limitStr ? parseInt(limitStr, 10) : 10
    unanswered = await answerFromFiles(query, { limit, json, vaultDb, provenance, provenanceDetail: freshness })
    if (unanswered === null) return
  }

  // If raw/implied-raw with query → direct FTS5 search (old `bun history` behavior)
  if (indexedRaw) {
    await rawSearch(query, {
      ...options,
      project,
      provenance,
      provenanceDetail: freshness,
      vaultDb,
      limit: limitStr ? parseInt(limitStr, 10) : 10,
    })
    return
  }

  if (query === undefined) {
    throw new Error("Recall search reached synthesis mode without a query")
  }

  // Default: LLM synthesis mode via recall()
  const issuesIn = since === undefined && project === undefined ? vaultDb : null
  if (issuesIn !== vaultDb) console.error("issues: left out with -s or -p; ask without them for issues")
  const recallOpts: RecallOptions = {
    allowMetered: options.allowMetered,
    raw: false,
    json: json,
    refresh: options.refresh,
    since,
    until: options.until,
    limit: limitStr ? parseInt(limitStr, 10) : 10,
    timeout: timeoutStr ? parseInt(timeoutStr, 10) : DEFAULT_SYNTHESIS_TIMEOUT_MS,
    projectFilter: project,
    provenance,
    provenanceDetail: freshness,
    vaultDb: issuesIn,
  }

  const agentEnabled = !!options.agent || !!options.debugPlan || process.env.RECALL_AGENT === "1"
  if (agentEnabled) {
    await runAgentSearch(query, options, recallOpts)
    return
  }

  // Normal search adds the vault semantic leg only with an explicit vault (rev23 P:70); raw, regex and agent stay FTS.
  const result = await recall(query, { ...recallOpts, vaultSemantic: issuesIn !== null })
  reportVaultSemantic(result, json)
  // The CLI's own verdict names its root and window on the result it prints, so a
  // stale answer says what it judged without the caller running a second tool.
  // 37777: recall judged the index again after its own refresh (it holds the only open connection that can), so keep
  // its verdict and drop an exit 3 the pre-read default set for a lag this answer has already closed.
  result.provenanceDetail ??= freshness
  // #40868: the refresh's coverage gap leaves an empty answer unproven (exit 3, the same as stale); a hit it did find
  // is still a hit. The gap is not a lag this answer closed, so it never drops an exit 3 the pre-read verdict set.
  if (result.provenance === "partial" && result.results.length === 0) process.exitCode = 3
  else if ((result.provenance === "complete" || result.provenance === "snapshot") && process.exitCode === 3) {
    process.exitCode = 0
  }
  reportSearchSkips(result, json)
  if (unanswered !== null && getGitLogs().length > 0) result.notSearched = unanswered.notSearched
  await formatRecallOutput(result, { json, searched: searchedByRecall(recallOpts, (unanswered?.searched ?? 0) > 0) })
  // A timed-out query model may still be loading natively, and agents wait for the process, not the output: once the
  // output is flushed, a degraded leg ends the process (CTO 0edff0e3 fix 2).
  if (result.vaultSemantic?.state === "degraded") {
    await new Promise<void>((resolve) => {
      process.stdout.write("", () => resolve())
    })
    await new Promise<void>((resolve) => {
      process.stderr.write("", () => resolve())
    })
    process.exit()
  }
}

function isBareQuestion(options: SearchOptions): boolean {
  const named = [options.since, options.until, options.project, options.timeout, options.agent, options.debugPlan]
  return named.every((option) => !option) && process.env.RECALL_AGENT !== "1"
}

const COMMITS = { limit: 5, timeoutMs: 3000 }

type Unanswered = Pick<CommitSearch, "searched" | "notSearched">

async function answerFromFiles(
  query: string,
  options: {
    limit: number
    json?: boolean
    vaultDb: string | null
    provenance: IndexProvenance
    provenanceDetail: IndexProvenanceDetail
  },
): Promise<Unanswered | null> {
  const { limit, json, vaultDb, provenance, provenanceDetail } = options
  const began = Date.now()
  const asked = query.replaceAll(/"|(?<=^|\s)-+/g, " ")
  const reading = searchCommits(asked, getGitLogs(), COMMITS)
  const { terms, matches } = await searchVault(asked, limit, vaultDb)
  const documents = terms.length === 0 ? [] : documentSearch(getDb(), terms.map(ftsPhrase).join(" OR "), limit)
  const { hits, searched, notSearched } = await reading
  const commits = hits.map(({ repository, id, day, subject, snippet }) => ({
    path: `${repository} ${id.slice(0, 12)}`,
    title: subject,
    changed: day,
    snippet,
  }))
  const durationMs = Date.now() - began
  const issues = matches.map(({ id, fsPath, title, ...match }) => ({
    ...match,
    path: vaultDb === null || fsPath === null ? id : path.join(vaultRootOf(vaultDb), fsPath),
    title: title ?? id,
  }))
  const results = [
    ...issues.map((hit) => ({ kind: "issue", ...hit })),
    ...documents.map((hit) => ({ kind: "document", ...hit })),
    ...commits.map((hit) => ({ kind: "commit", ...hit })),
  ]
  const empty = [
    ...(vaultDb !== null && issues.length === 0 ? ["issues"] : []),
    ...(documents.length === 0 ? ["documents"] : []),
    ...(searched > 0 && commits.length === 0 ? ["commits"] : []),
  ]
  const printEmpty = () => {
    if (empty.length > 0) console.log(`Nothing in: ${empty.join(", ")}.`)
    if (notSearched.length > 0) console.log(`Commits not searched: ${notSearched.join("; ")}.`)
  }
  if (results.length === 0) {
    if (!json && getGitLogs().length > 0) printEmpty()
    return { searched, notSearched }
  }
  if (json) {
    const answer = { query, provenance, provenanceDetail, synthesis: null, results, notSearched, durationMs }
    console.log(JSON.stringify(answer, null, 2))
  } else {
    printFiles("Issues, as of now", issues)
    printFiles(`Documents, as of ${provenanceDetail.lastRebuild ?? "an unknown time"}`, documents)
    printFiles("Commits, as of now", commits)
    printEmpty()
    console.log(`Conversations weren't searched: -s 30d or -i m searches them. (${durationMs}ms)`)
  }
  closeDb()
  return null
}

type PrintedFile = Pick<DocumentHit, "path" | "title" | "snippet"> &
  Pick<VaultMatch, "state" | "filed" | "changed" | "replacedBy">

function printFiles(heading: string, files: readonly PrintedFile[]): void {
  if (files.length === 0) return
  console.log(`${BOLD}${heading}${RESET}`)
  files.forEach((file, i) => {
    const successor = file.replacedBy === undefined ? undefined : `REPLACED BY ${file.replacedBy}`
    const filed = file.filed && `filed ${file.filed}`
    const changed = filed && file.changed ? `changed ${file.changed}` : file.changed
    const dates = file.filed === file.changed ? filed : [filed, changed].filter(Boolean).join(", ")
    const about = [file.path, file.state, dates, successor].filter(Boolean).join(" · ")
    const excerpt = file.snippet
      .replaceAll(/>>>|<<<|[«»]/g, "")
      .replaceAll(/\s+/g, " ")
      .trim()
    const lines = [`${i + 1}. ${file.title}`, about, excerpt === file.title ? "" : `${DIM}${excerpt}${RESET}`]
    console.log(lines.filter(Boolean).join("\n   "))
  })
  console.log()
}

async function runAgentSearch(query: string, options: SearchOptions, base: RecallOptions): Promise<void> {
  const { recallAgent } = await import("./agent.ts")
  const agentOpts: AgentRecallOptions = {
    ...base,
    round2: options.round2 ?? "auto",
    maxRounds: options.maxRounds ? (parseInt(options.maxRounds, 10) === 1 ? 1 : 2) : 2,
    planTimeoutMs: options.planTimeout ? parseInt(options.planTimeout, 10) : undefined,
    debugPlan: !!options.debugPlan,
    speculativeSynth: options.speculativeSynth,
  }

  const result = await recallAgent(query, agentOpts)
  const searched = searchedByRecall(base)
  reportSearchSkips(result, options.json)

  // The CLI's own verdict names its root and window on the result it prints, so a
  // stale answer says what it judged without the caller running a second tool.
  if (base.provenanceDetail) result.provenanceDetail = base.provenanceDetail

  // A failed planner falls through to the default recall: a degraded answer whatever it found, never a clean one.
  // With no fall-through hits nothing else marks it, so exit 0 read as "searched, found nothing" (pair-042).
  if (result.fellThrough) process.exitCode = 3

  // Check FIRST, before requireSynthesizedAnswer would throw a generic "no
  // synthesized answer" error that discards the lexical hits recallAgent()
  // already found — mirrors formatRecallOutput's own ordering on the
  // non-agent path (same reasoning, see its comment). Agent mode used to
  // skip straight to requireSynthesizedAnswer and let it throw uncaught,
  // which discarded the found results and exited 1 (generic crash) instead
  // of the documented 3 (degraded-but-useful).
  // @i/20-search-and-memory/agent-mode-skips-exit-3
  if (result.synthesisFailure) {
    await formatRecallOutput(result, { json: options.json, searched })
    return
  }

  requireSynthesizedAnswer(result)

  if (options.json) {
    console.log(JSON.stringify(recallJsonEnvelope(result, searched), null, 2))
    return
  }

  // Always print the one-line per-round trace so users can see what was searched.
  printAgentTrace(result, !!options.debugPlan)

  if (result.results.length === 0) {
    const rawProbe = await probeLiteralRawMatches(query, base)
    if (rawProbe && rawProbe.result.results.length > 0) {
      console.log(
        `${YELLOW}⚠ recall: agent variants missed literal raw matches; showing raw hits for "${rawProbe.token}".${RESET}\n`,
      )
      formatRawRecallResults(rawProbe.result)
      const costText = await formatRecallCost(result)
      if (costText) console.log(`${DIM}${costText}${RESET}`)
      return
    }
  }

  // Reuse the standard output formatter for the final answer.
  await formatRecallOutput(result, { json: false, searched })

  // Surface the synth path explicitly after the answer — users should know
  // whether the answer was short-circuited after round 1 or cost 2 synth
  // calls (one of which was wasted).
  const synthLabel = describeSynthPath(result.trace)
  if (synthLabel) {
    console.log(`${DIM}${synthLabel}${RESET}`)
  }

  if (result.traceFile) {
    console.log(`${DIM}trace: ${result.traceFile}${RESET}`)
  }
}

function literalRawProbeTokens(query: string): string[] {
  const seen = new Set<string>()
  return (query.match(/[\p{L}\p{N}_@#./:-]+/gu) ?? [])
    .map((token) => token.replace(/^[^\p{L}\p{N}_@#]+|[^\p{L}\p{N}_@#]+$/gu, ""))
    .filter((token) => token.length >= 3)
    .filter((token) => !isStopword(token))
    .filter((token) => {
      const key = token.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => b.length - a.length)
    .slice(0, 5)
}

async function probeLiteralRawMatches(
  query: string,
  base: RecallOptions,
): Promise<{ token: string; result: RecallResult } | null> {
  const tokens = literalRawProbeTokens(query)
  if (tokens.length === 0) return null

  const db = getDb()
  const sessionTitles = (await retrieveCandidates({ db, query: "", titles: true })).titles
  const limit = base.limit ?? 10
  const { sinceTime, untilTime } = resolveSearchWindow(base.since, base.until)
  const projectFilter = base.projectFilter

  for (const token of tokens) {
    const start = Date.now()
    const { messages: messageResults, projectContent: contentResults } = await retrieveCandidates({
      db,
      query: token,
      messages: { limit, sinceTime, untilTime, projectFilter, snippetTokens: 200 },
      projectContent: {
        limit,
        projectFilter,
        types: ["bead", "session_memory", "project_memory", "doc", "claude_md", "llm_research"] as ContentType[],
      },
    })

    // 29981: omit collapsedCopyLocations — literal-raw probe, not the --json page the KPI reads.
    const results: RecallSearchResult[] = [
      ...messageResults.results.map((r) => ({
        type: "message" as const,
        sessionId: r.session_id,
        sessionTitle: sessionTitles.get(r.session_id) ?? null,
        timestamp: Number(r.timestamp),
        snippet: r.snippet || (r.content?.slice(0, 500) ?? ""),
        rank: r.rank,
      })),
      ...contentResults.results.map((r) => ({
        type: r.content_type as RecallSearchResult["type"],
        sessionId: r.source_id,
        sessionTitle: r.title ?? sessionTitles.get(r.source_id) ?? null,
        timestamp: Number(r.timestamp),
        snippet: r.snippet || r.content.slice(0, 500),
        rank: r.rank,
      })),
    ]
      .sort((a, b) => a.rank - b.rank)
      .slice(0, limit)

    if (results.length > 0) {
      const durationMs = Date.now() - start
      return {
        token,
        result: {
          query: token,
          provenance: base.provenance ?? "unknown",
          synthesis: null,
          results,
          durationMs,
          timing: { searchMs: durationMs },
        },
      }
    }
  }

  return null
}

function describeSynthPath(trace: AgentRecallResult["trace"]): string {
  const { synthPath, synthCallsUsed, round1ShortCircuited, rounds } = trace
  if (!synthPath || synthPath === "none") return ""

  const calls = synthCallsUsed ?? 1
  const callsLabel = calls === 2 ? "2 synth calls (1 WASTED)" : "1 synth call"
  const round2Ran = (rounds[1]?.variants.length ?? 0) > 0

  // Four honest outcomes:
  if (!round2Ran) {
    // Round 1 was enough (short-circuit or max-rounds=1). One synth call.
    return `↳ short-circuited after round 1 — ${callsLabel}`
  }
  if (round1ShortCircuited) {
    // Round 2 ran but was judged marginal; spec answer was used. One synth call.
    return `↳ round 2 ran but was marginal — used round-1 speculative synth — ${callsLabel}`
  }
  if (calls === 2) {
    // Speculative was fired AND a fresh synth was also needed. Two synth calls.
    return `↳ round 2 added new top-K docs — fresh synth ran AND speculative was WASTED — ${callsLabel}`
  }
  // Speculative was disabled; single fresh synth on merged results.
  return `↳ fresh synth on merged round-1+round-2 results (speculative disabled) — ${callsLabel}`
}

function printAgentTrace(result: AgentRecallResult, debugPlan: boolean): void {
  for (const round of result.trace.rounds) {
    const label = round.round === 1 ? "plan r1" : `plan r2 (${round.mode ?? "?"})`
    const plannerInfo = round.planner.model
      ? `${round.planner.model} ${round.planner.elapsedMs}ms`
      : round.planner.error
        ? `${DIM}no-planner (${round.planner.error})${RESET}`
        : `${DIM}no-planner${RESET}`

    console.log(`${DIM}[${label}]${RESET} ${plannerInfo}`)

    const plan = round.plan as QueryPlan | null
    if (plan && round.variants.length > 0) {
      console.log(
        `  ${DIM}variants (${round.variants.length}):${RESET} ${round.variants.slice(0, 10).join(", ")}${round.variants.length > 10 ? ", …" : ""}`,
      )

      if (debugPlan) {
        if (plan.keywords.length) console.log(`    keywords: ${plan.keywords.join(", ")}`)
        if (plan.phrases.length) console.log(`    phrases:  ${plan.phrases.join(" | ")}`)
        if (plan.concepts.length) console.log(`    concepts: ${plan.concepts.join(", ")}`)
        if (plan.paths.length) console.log(`    paths:    ${plan.paths.join(", ")}`)
        if (plan.errors.length) console.log(`    errors:   ${plan.errors.join(" | ")}`)
        if (plan.bead_ids.length) console.log(`    bead_ids: ${plan.bead_ids.join(", ")}`)
        if (plan.time_hint) console.log(`    time_hint: ${plan.time_hint}`)
        if (plan.notes) console.log(`    notes: ${plan.notes}`)
      }
    }

    if (round.variants.length > 0) {
      const s = round.stats
      console.log(
        `  ${DIM}fanout:${RESET} ${s.totalQueries} queries → ${s.rawHits} raw → ${s.uniqueDocs} unique, top-coverage=${s.topCoverage}/${round.variants.length}, median=${s.medianCoverage} (${s.msTotal}ms)`,
      )
    }
  }

  const d = result.trace.decision
  if (result.trace.rounds.length > 0) {
    console.log(`${DIM}[decide]${RESET} round2=${d.round2Mode} — ${d.reason}`)
  }

  if (result.trace.synthPath && result.trace.synthPath !== "none") {
    console.log(`${DIM}[synth]${RESET} path=${result.trace.synthPath}`)
  }

  if (result.fellThrough) {
    const reason = result.trace.rounds[0]?.planner.error ?? "planner unavailable"
    console.log(`${DIM}[fallthrough]${RESET} ${reason} — used default recall`)
  }
  console.log()
}

// ============================================================================
// Recall output (synthesis mode)
// ============================================================================

async function formatRecallCost(result: RecallResult): Promise<string | undefined> {
  if (result.list_equivalent_basis !== undefined) {
    const { requireLlm } = await import("./llm-backend.ts")
    const llm = await requireLlm("Recall cost display")
    return llm.formatCostColumns(llm.deserializeCost(result))
  }
}

async function formatRecallOutput(result: RecallResult, options: { json?: boolean; searched: string }): Promise<void> {
  const costText = options.json ? undefined : await formatRecallCost(result)
  // Check FIRST, before requireSynthesizedAnswer would throw a generic
  // "no synthesized answer" error that discards the rich diagnostic report
  // recall() already built. A synthesis failure with lexical results in
  // hand is a distinct, better-understood case than "nothing came back."
  if (result.synthesisFailure) {
    renderSynthesisFailure(result, result.synthesisFailure, options)
    if (!options.json && costText) console.log(`${DIM}${costText}${RESET}`)
    return
  }

  requireSynthesizedAnswer(result)

  if (options.json) {
    console.log(JSON.stringify(recallJsonEnvelope(result, options.searched), null, 2))
    return
  }

  if (result.results.length === 0) {
    // #4 — agent zero-result lie. When agent mode returns 0 but the literal
    // query is non-empty + non-trivial, surface explicitly that the FTS fanout
    // returned 0 and suggest --raw fallback. The previous "No results found"
    // looked authoritative when it wasn't — raw mode with the same token
    // may return matches (variant-construction bug class).
    if (result.skipped?.length) {
      console.log(`No results returned from partial search for "${result.query}"`)
    } else if (result.provenance === "complete") {
      console.log(`No results found for "${result.query}"`)
    } else {
      console.log(`0 results${unprovenSuffix(result.provenance, result.provenanceDetail)} for "${result.query}"`)
    }
    printIndexAge(result.provenance, result.provenanceDetail)
    console.log(options.searched)
    if (result.query.trim().length > 0) {
      const probeToken = literalRawProbeTokens(result.query)[0] ?? result.query.split(/\s+/)[0]
      console.log(
        `${DIM}  Note: if you expect matches, try \`bun recall --raw "${probeToken}"\`. Agent mode's planner-generated FTS variants may not cover the literal token.${RESET}`,
      )
    }
    console.log(`${DIM}(searched in ${result.durationMs}ms)${RESET}`)
    if (costText) console.log(`${DIM}${costText}${RESET}`)
    return
  }

  console.log(result.synthesis)
  console.log()
  const uniqueSessions = new Set(result.results.map((r) => r.sessionId)).size
  const timingParts = [`${result.durationMs}ms`]
  if (result.timing) {
    timingParts.push(`search=${result.timing.searchMs}ms`)
    if (result.timing.llmMs !== undefined) timingParts.push(`llm=${result.timing.llmMs}ms`)
  }
  console.log(
    `${DIM}${result.results.length} results${unprovenSuffix(result.provenance, result.provenanceDetail)} from ${uniqueSessions} sessions (${timingParts.join(", ")})${RESET}`,
  )
  printIndexAge(result.provenance, result.provenanceDetail)
  if (costText) console.log(`${DIM}${costText}${RESET}`)
}

function requireSynthesizedAnswer(result: RecallResult): void {
  if (result.results.length === 0 || result.synthesis) return
  throw new Error(
    "Recall synthesis failed or is unavailable; no synthesized answer was produced. " +
      "Configure TRIBE_LLM_DIR and provider credentials, or rerun with --raw for lexical results.",
  )
}

/** Shared per-result renderer — used by raw mode and by the synthesis-failure report, so failed synthesis never has to throw its lexical hits away. */
function printResultEntries(results: RecallSearchResult[]): void {
  for (const r of results) {
    const date = new Date(r.timestamp)
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d+Z$/, "Z")
    const lineInfo = r.line
      ? r.duplicateLine
        ? ` L${r.line}, also line ${r.duplicateLine}`
        : ` L${r.line}`
      : r.duplicateLine
        ? ` also line ${r.duplicateLine}`
        : ""
    const detail = lineInfo ? `,${lineInfo}` : ""
    const typeLabel = formatType(r.type)
    const sessionLabel = r.sessionTitle ? `${r.sessionTitle}` : `${r.sessionId.slice(0, 8)}...`
    console.log(`${typeLabel} ${BOLD}${sessionLabel}${RESET} ${DIM}(${date}${detail})${RESET}`)

    const highlighted = r.snippet.replace(/>>>/g, `${BOLD}${YELLOW}`).replace(/<<</g, RESET)
    const indented = highlighted
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")
    console.log(indented)
    if (r.wholeAt) console.log(`  ${DIM}${onlyWhatWasSaid(r.wholeAt)}${RESET}`)
    console.log()
  }
}

function onlyWhatWasSaid(wholeAt: string): string {
  return `an old conversation: only what was said in it is searched; the whole lies in ${wholeAt}`
}

function formatRawRecallResults(result: RecallResult): void {
  console.log(
    `${BOLD}${result.results.length} results${unprovenSuffix(result.provenance, result.provenanceDetail)}${RESET} for "${result.query}":\n`,
  )
  printIndexAge(result.provenance, result.provenanceDetail)
  printResultEntries(result.results)

  const timingParts = [`${result.durationMs}ms`]
  if (result.timing) {
    timingParts.push(`search=${result.timing.searchMs}ms`)
    if (result.timing.llmMs !== undefined) timingParts.push(`llm=${result.timing.llmMs}ms`)
  }
  console.log(`${DIM}(${timingParts.join(", ")})${RESET}`)
}

/**
 * The tool is BROKEN, not empty — lexical search succeeded but the LLM
 * synthesis step didn't. Render a report that's impossible to mistake for
 * "no prior work exists": an unambiguous banner, per-attempt provider
 * detail, budget accounting, what got excluded and why, what DID work
 * (the lexical hits, printed below, never dropped), and a concrete retry
 * command naming a provider that's actually available on this host.
 *
 * Exit code 3 (distinct from 0=full success, 1=hard crash, 2=CLI usage
 * error already used elsewhere in this CLI) — a caller or script must be
 * able to tell "search worked, synthesis degraded" apart from both a clean
 * run and a total failure. Silently returning 0 here would be its own
 * silent-failure variant: real, unsummarized results sitting behind a
 * green exit code nobody double-checks.
 */
function renderSynthesisFailure(
  result: RecallResult,
  diag: SynthesisDiagnostics,
  options: { json?: boolean; searched: string },
): void {
  process.exitCode = 3

  if (options.json) {
    console.log(JSON.stringify(recallJsonEnvelope(result, options.searched), null, 2))
    return
  }

  // 37776: an excluded route is not a broken tool. When nothing was even raced because every candidate was excluded,
  // the cause is the route (a logged-out CLI, a missing key, a host deny list), and the headline says so; "THE TOOL IS
  // BROKEN, NOT EMPTY" stays for a synthesis that had a live candidate and failed anyway.
  const nothingRaced = diag.batches.length === 0 && diag.excludedProviders.length > 0
  console.log(
    `${BOLD}${RED}⚠ RECALL SYNTHESIS FAILED — ${nothingRaced ? "NO CONFIGURED ROUTE CAN ANSWER" : "THE TOOL IS BROKEN, NOT EMPTY"}${RESET}`,
  )
  console.log(
    `${BOLD}Lexical search found ${result.results.length} result(s)${unprovenSuffix(result.provenance, result.provenanceDetail)} for "${result.query}" — the LLM step that summarizes them did not complete.${RESET}`,
  )
  console.log(diag.summary)
  console.log()

  // Budget accounting — total, per-batch allocation vs actual spend, and
  // what was left over. This is the exact detail (e.g. "8265ms then only
  // 1735ms left") that made the original provider-starvation bug diagnosable.
  console.log(`${BOLD}Budget:${RESET} ${diag.totalBudgetMs}ms total`)
  if (diag.batches.length === 0 && diag.excludedProviders.length > 0) {
    console.log(`  (no batch was ever raced — see "Excluded before racing" below)`)
  } else if (diag.batches.length === 0) {
    console.log(`  (no batch was ever raced — see the summary above)`)
  }
  for (const b of diag.batches) {
    const leftAfter = Math.max(0, b.budgetAtStartMs - b.elapsedMs)
    console.log(
      `  [${b.modelIds.join(", ")}] given ${b.allocatedMs}ms (of ${b.budgetAtStartMs}ms remaining) → ` +
        `took ${b.elapsedMs}ms${b.timedOut ? " (hit its share timeout)" : ""} → ${leftAfter}ms left for the next batch`,
    )
  }
  console.log()

  // Per-model attempt detail — model, provider, why it failed, timing.
  if (diag.attempts.length > 0) {
    console.log(`${BOLD}Attempts:${RESET}`)
    for (const a of diag.attempts) {
      const reason = a.error ?? a.status
      console.log(
        `  ${a.modelId} (${a.provider}): ${a.status} — ${reason} — ${a.elapsedMs}ms of ${a.timeoutMs}ms given`,
      )
    }
    console.log()
  }

  // Excluded providers — key missing vs key present but flagged dead.
  if (diag.excludedProviders.length > 0) {
    console.log(`${BOLD}Excluded before racing:${RESET}`)
    for (const e of diag.excludedProviders) {
      console.log(`  ${e.provider} (${e.modelId}) — ${e.reason}`)
    }
    console.log()
  }

  // What DID work — never let a synthesis failure imply the search failed too.
  const searchMs = result.timing?.searchMs
  const lexicalMs = result.timing?.lexicalMs
  console.log(
    `${GREEN}Lexical search: OK${RESET} — found ${result.results.length} result(s)${searchMs !== undefined ? ` in ${searchMs}ms` : ""}${lexicalMs !== undefined ? ` (lexical ${Math.round(lexicalMs)}ms)` : ""} (shown below).`,
  )
  console.log()

  // Concrete next action — name providers that actually work on THIS host,
  // not the ones already known dead (they're in "Excluded" above).
  console.log(`${BOLD}Next steps:${RESET}`)
  const q = JSON.stringify(result.query)
  console.log(`  • See the lexical results without needing an LLM: bun recall ${q} --raw`)
  if (diag.consideredProviders.length > 0) {
    const suggestedTimeout = suggestRetryTimeoutMs(diag.totalBudgetMs, diag.attempts)
    const providers = [...new Set(diag.consideredProviders)].join(", ")
    console.log(`  • Retry with more time for ${providers}: bun recall ${q} --timeout ${suggestedTimeout}`)
  } else if (diag.excludedProviders.length > 0) {
    // Every candidate was excluded before any call: the reason on each line above is the cause (a missing key, a
    // logged-out CLI, the host deny list) — never assume it was the key.
    console.log(`  • No configured route was available to try — see "Excluded before racing" above for why.`)
  } else {
    console.log(`  • No provider was available to try — see the summary above (likely TRIBE_LLM_DIR is unset).`)
  }
  console.log(
    `  • Provider exclusions come from RECALL_LLM_DENY_PROVIDERS in the current environment — change the environment source that exports it if an excluded provider is working now.`,
  )
  console.log()

  printResultEntries(result.results)

  if (diag.rawStack) {
    console.log(`${DIM}raw error (debugging only, not the primary signal):${RESET}`)
    console.log(`${DIM}${diag.rawStack}${RESET}`)
  }
}

function formatType(type: string): string {
  switch (type) {
    case "message":
      return `${CYAN}[msg]${RESET}`
    case "bead":
      return `${MAGENTA}[bead]${RESET}`
    case "session_memory":
      return `${GREEN}[memory]${RESET}`
    case "project_memory":
      return `${GREEN}[proj-mem]${RESET}`
    case "doc":
      return `${CYAN}[doc]${RESET}`
    case "claude_md":
      return `${DIM}[claude]${RESET}`
    default:
      return `[${type}]`
  }
}

// ============================================================================
// Raw FTS5 search (old `bun history` behavior)
// ============================================================================

interface RawSearchOptions extends Omit<SearchOptions, "limit"> {
  limit: number
  provenance: IndexProvenance
  provenanceDetail?: IndexProvenanceDetail
  /** The vault the command boundary resolved, or null when none is bound. */
  vaultDb: string | null
}

async function rawSearch(query: string | undefined, options: RawSearchOptions): Promise<void> {
  const { include, question, response, tool, since, project, session, limit, json } = options
  let { provenance, provenanceDetail } = options
  const { vaultDb } = options

  // Parse time filter
  const { sinceTime, untilTime } = resolveSearchWindow(since, options.until)

  // Parse content types
  let types: ContentType[] | undefined
  if (include) {
    types = parseInclude(include)
    if (types.length === 0) {
      console.error(`Invalid include types: ${include}`)
      console.error(
        "Valid types: m,b,e,d,c or messages,beads,session_memory,project_memory,docs,claude_md,llm_research",
      )
      process.exit(1)
    }
  }

  // Determine message type filter
  const messageType: "user" | "assistant" | undefined =
    question && response ? undefined : question ? "user" : response ? "assistant" : undefined

  // Build search description
  const searchDesc: string[] = []
  if (query) searchDesc.push(`"${query}"`)
  if (types) {
    const typeNames = types.map((t) => (t === "message" ? "messages" : t + "s"))
    searchDesc.push(`in ${typeNames.join(", ")}`)
  }
  if (messageType === "user") searchDesc.push("(questions only)")
  else if (messageType === "assistant") searchDesc.push("(responses only)")
  if (tool) searchDesc.push(`with tool ${tool}`)
  if (since) searchDesc.push(`since ${since}`)
  else searchDesc.push("last 30d")
  if (project) searchDesc.push(`in project ${project}`)
  if (session) searchDesc.push(`session ${session.slice(0, 8)}...`)

  const searchDescription = `${DIM}Searching: ${searchDesc.join(" ")}${RESET}\n`
  if (json) console.error(searchDescription)
  else console.log(searchDescription)

  const startTime = Date.now()
  if (
    untilTime !== undefined &&
    !json &&
    query &&
    session === undefined &&
    provenance !== "snapshot" &&
    (!types || types.includes("message"))
  ) {
    throw new Error(
      "--until requires --json for indexed raw message search; human output can enrich from live transcripts",
    )
  }
  const db = getDb()

  // 37777: `--raw` is the read most callers use, and the bead's own repro ran through it. It answers from the same
  // index, so it takes the same foreground refresh — capped, and loud about whatever the cap left unread.
  const refreshReceipt = await refreshIndexBeforeRead({ refresh: options.refresh, projectRoot: project, session }, db)
  // The refresh may have brought the index up to date; the printed suffix and age line describe the index just read.
  const afterRefresh = readIndexFreshness({ refresh: options.refresh, since })
  provenance = afterRefresh.provenance
  // The same receipt whose lines stderr already shows, so a machine consumer can tell a partial refresh from a full
  // one: `refresh: null` when this read ran none. #40868: an age-fresh verdict is lowered to "partial" when that
  // receipt named providers it could not read, or stopped short — the answer never claims coverage it did not read.
  const scope = refreshReceipt === undefined ? null : refreshScope(refreshReceipt)
  if (afterRefresh.provenance === "snapshot") {
    provenanceDetail = { ...afterRefresh, refresh: scope }
  } else {
    const lowered = provenanceForRefreshCoverage(afterRefresh.provenance, scope)
    provenance = lowered
    provenanceDetail = { ...afterRefresh, provenance: lowered, refresh: scope }
  }
  // A raw read that cured the index must not exit 3 for the lag it just closed (37777).
  if ((provenance === "complete" || provenance === "snapshot") && process.exitCode === 3) process.exitCode = 0

  let resolvedSession = session
  if (session !== undefined) {
    const exactRow = db.prepare(assertSingleStatement("SELECT id FROM sessions WHERE id = ? LIMIT 1")).get(session) as
      | { id: string }
      | undefined
    if (!exactRow && !session.includes(":")) {
      const candidateRows = db
        .prepare(
          assertSingleStatement(
            "SELECT id FROM sessions WHERE id IN (?, ?, ?) OR id LIKE ? OR id LIKE ? OR id LIKE ? OR id LIKE ? ORDER BY updated_at DESC",
          ),
        )
        .all(
          `codex:${session}`,
          `grok:${session}`,
          `agy:${session}`,
          `codex:${session}%`,
          `grok:${session}%`,
          `agy:${session}%`,
          `${session}%`,
        ) as Array<{ id: string }>
      const uniqueIds = Array.from(new Set(candidateRows.map((r) => r.id)))
      if (uniqueIds.length === 1) {
        resolvedSession = uniqueIds[0]
      } else if (uniqueIds.length > 1) {
        console.error(
          `recall: ambiguous --session ${session} in ${db.filename} (matching ${searchDesc.join(" ")}); ` +
            `pass the required <provider>:<uuid> form: ${uniqueIds.join(", ")}`,
        )
        process.exitCode = 1
        closeDb()
        return
      } else {
        console.error(
          `recall: session ${session} not found in ${db.filename} (searched ${searchDesc.join(" ")}); ` +
            `provider sessions require the <provider>:<uuid> form (e.g. codex:${session})`,
        )
        process.exitCode = 1
        closeDb()
        return
      }
    }
  }

  // Determine which sources to search
  const searchMessages = !types || types.includes("message")
  const contentTypes = types?.filter((t) => t !== "message") as ContentType[] | undefined
  // Content rows have no message role, including when both roles are selected.
  const searchContent =
    resolvedSession === undefined && !question && !response && (!types || (contentTypes && contentTypes.length > 0))
  // Project source types are persistent knowledge and ignore the raw time filter.
  const projectSourceTypes = new Set(["bead", "session_memory", "project_memory", "doc", "claude_md"])
  const contentSinceTime = contentTypes?.every((t) => projectSourceTypes.has(t)) ? undefined : sinceTime
  // A vault row cannot honor message role/tool/session or Recall content-type filters.
  const vaultFilterActive =
    question || response || tool !== undefined || resolvedSession !== undefined || types?.includes("bead") === false

  // Build search options
  const messageOpts: MessageSearchOptions & { mode?: "exact" } = {
    limit,
    sinceTime,
    untilTime,
    messageType,
    toolName: tool,
    session: resolvedSession === undefined ? undefined : { id: resolvedSession, scope: "exact" },
  }

  if (project) {
    messageOpts.projectFilter = project.replace(/\*/g, "")
  }

  const candidates = query
    ? await retrieveCandidates({
        db,
        query,
        ...(searchMessages ? { messages: messageOpts } : {}),
        ...(searchContent && contentTypes?.length !== 0
          ? {
              projectContent: {
                limit,
                projectFilter: project?.replace(/\*/g, ""),
                types: contentTypes,
                sinceTime: contentSinceTime,
                untilTime,
              },
            }
          : {}),
        ...(!vaultFilterActive ? { vault: { limit, dbPath: vaultDb } } : {}),
        titles: true,
      })
    : await retrieveCandidates({ db, query: "", titles: true })

  // Search messages table if needed
  let messageResults: {
    results: (MessageRecord & {
      snippet: string
      project_path: string
      cwd?: string | null
      whole_at?: string | null
      rank: number
      collapsedCopyCount?: number
      collapsedCopyLocations?: { session_id: string; line: number | null }[]
    })[]
    total: number
    capped?: RecallSkip
  } = { results: [], total: 0 }
  if (searchMessages && query) {
    messageResults = {
      results: candidates.messages.results,
      total: candidates.messages.total ?? 0,
      capped: "capped" in candidates.messages ? candidates.messages.capped : undefined,
    }
  } else if (searchMessages && !query) {
    const recentQuery = `
      SELECT top.*,
             (SELECT d.line FROM messages d WHERE d.session_id = top.session_id AND d.duplicate_of = top.line LIMIT 1) as duplicate_line,
             '' as snippet, 0 as rank
      FROM (
        SELECT m.*, s.project_path, s.cwd, ${WHOLE_AT_SQL}
        FROM messages m
        JOIN sessions s ON m.session_id = s.id
        WHERE 1=1
        AND (m.duplicate_of IS NULL)
        ${sinceTime !== undefined ? "AND m.timestamp >= ?" : ""}
        ${untilTime === undefined ? "" : "AND m.timestamp <= ?"}
        ${messageType ? "AND m.type = ?" : ""}
        ${tool ? "AND m.tool_name = ?" : ""}
        ${resolvedSession ? "AND m.session_id = ?" : ""}
        ${project ? "AND s.cwd LIKE ?" : ""}
        ORDER BY m.timestamp DESC
        LIMIT ?
      ) top
    `
    const params: (string | number)[] = []
    if (sinceTime !== undefined) params.push(sinceTime)
    if (untilTime !== undefined) params.push(untilTime)
    if (messageType) params.push(messageType)
    if (tool) params.push(tool)
    if (resolvedSession) params.push(resolvedSession)
    if (project) params.push(`%${project.replace(/\*/g, "")}%`)
    params.push(limit)

    const results = db.prepare(assertSingleStatement(recentQuery)).all(...params) as (MessageRecord & {
      snippet: string
      project_path: string
      cwd?: string | null
      rank: number
    })[]
    messageResults = { results, total: results.length }
  }

  if (resolvedSession !== undefined && messageResults.total === 0) {
    console.error(
      `recall: session ${resolvedSession} has no indexed messages matching ${searchDesc.join(" ")} in ${db.filename}; ` +
        `non-session content and vault rows were excluded; this process's live, not-yet-indexed session was not searched`,
    )
    process.exitCode = 1
    closeDb()
    return
  }

  const contentResults: { results: (ContentRecord & { snippet: string; rank: number })[]; total: number } = {
    results: candidates.projectContent.results,
    total: candidates.projectContent.total ?? 0,
  }

  // The vault has no message role/tool/session metadata or Recall content
  // type, so omit it when those filters are active rather than returning
  // rows that cannot honor the caller's constraint.
  const vault = candidates.vault
  const vaultMatches: VaultMatch[] = vault?.matches ?? []

  const total = messageResults.total + contentResults.total + vaultMatches.length
  const looked: ContentType[] = [
    ...(vault === null || vaultDb === null ? [] : (["bead"] as const)),
    ...(searchContent ? (contentTypes ?? (["doc"] as const)).filter((type) => type !== "bead") : []),
    ...(searchMessages ? (["message"] as const) : []),
  ]
  const searched = searchedWhere(looked, { since, project })
  const duration = Date.now() - startTime
  const sessionTitles = candidates.titles

  const typeIcons: Record<string, string> = {
    message: "\u{1F4AC}",
    user: "\u{1F464}",
    assistant: "\u{1F916}",
    bead: "\u{1F41E}",
    session_memory: "\u{1F4A1}",
    project_memory: "\u{1F4A1}",
    doc: "\u{1F4D6}",
    claude_md: "\u{1F4D1}",
  }
  const typeColors: Record<string, string> = {
    message: CYAN,
    user: CYAN,
    assistant: CYAN,
    bead: MAGENTA,
    session_memory: GREEN,
    project_memory: GREEN,
    doc: CYAN,
    claude_md: "",
  }

  if (json) {
    const allResults = [
      ...messageResults.results.map((r) => ({
        contentType: "message" as const,
        sourceId: r.session_id,
        projectPath: r.cwd ?? r.project_path,
        cwd: r.cwd ?? null,
        title: sessionTitles.get(r.session_id) || null,
        timestamp: r.timestamp,
        snippet: r.snippet,
        rank: r.rank,
        type: r.type,
        line: r.line ?? null,
        uuid: r.uuid ?? null,
        duplicateLine: (r as { duplicate_line?: number | null }).duplicate_line ?? null,
        collapsedCopyCount: r.collapsedCopyLocations?.length ?? r.collapsedCopyCount ?? null,
        collapsedCopyLocations: r.collapsedCopyLocations ?? null,
        wholeAt: r.whole_at ?? null,
      })),
      ...contentResults.results.map((r) => ({
        contentType: r.content_type,
        sourceId: r.content_type === "bead" ? nameInProject(r.source_id) : r.source_id,
        projectPath: r.project_path,
        title: r.title,
        timestamp: r.timestamp,
        snippet: r.snippet,
        rank: r.rank,
      })),
      ...vaultMatches.map((v) => ({
        contentType: "vault" as const,
        sourceId: v.fsPath ?? v.id,
        projectPath: null,
        title: v.title ?? v.fsPath ?? v.name ?? null,
        // Vault docs are persistent project knowledge, not a transcript
        // moment — there is no message timestamp to report. Explicit null,
        // never a fabricated "now", so a machine consumer can tell the two
        // apart rather than silently sorting a vault hit as freshly-written.
        timestamp: null,
        snippet: v.snippet,
        rank: v.rank,
      })),
    ]
    const unprovenEmpty = provenance !== "complete" && provenance !== "snapshot" && total === 0
    // #40868: a partial refresh cannot support an absence claim, so the empty answer is unproven (the same exit 3
    // stale uses). A hit it did find is still a hit, so a partial answer with results stays a clean exit.
    if (unprovenEmpty && provenance === "partial") process.exitCode = 3
    console.log(
      JSON.stringify(
        {
          query,
          provenance,
          provenanceDetail,
          total: unprovenEmpty ? null : total,
          durationMs: duration,
          results: unprovenEmpty ? null : allResults,
          ...(total === 0 ? { searched } : {}),
          ...(messageResults.capped ? { skipped: [messageResults.capped] } : {}),
          ...(vault !== null && vaultDb !== null
            ? {
                vaultQuery: {
                  form: vault.form,
                  terms: vault.terms,
                  unmatched: vault.unmatched,
                  matched: vault.matched,
                },
              }
            : {}),
        },
        null,
        2,
      ),
    )
    closeDb()
    return
  }

  // Search live session (current, not yet indexed)
  const liveResults =
    provenance !== "snapshot" && query && searchMessages && session === undefined
      ? searchLiveSession(query, Math.min(5, limit))
      : []
  const totalWithLive = total + liveResults.length

  if (totalWithLive === 0) {
    const queryPart = query ? ` for "${query}"` : ""
    if (provenance === "complete") {
      console.log(`No matches found${queryPart} (searched in ${duration}ms)`)
    } else {
      console.log(`0 matches${unprovenSuffix(provenance, provenanceDetail)}${queryPart} (searched in ${duration}ms)`)
    }
    printIndexAge(provenance, provenanceDetail)
    console.log(searched)
    if (provenance === "partial") process.exitCode = 3
    closeDb()
    return
  }

  const queryPart = query ? ` for "${query}"` : ""
  console.log(
    `Found ${totalWithLive} matches${unprovenSuffix(provenance, provenanceDetail)}${queryPart} in ${duration}ms:\n`,
  )
  printIndexAge(provenance, provenanceDetail)

  // Display live session results first
  if (liveResults.length > 0) {
    console.log(`\u2501`.repeat(60))
    console.log(`\u{1F534} CURRENT SESSION  |  ${liveResults.length} matches`)
    console.log(`\u2501`.repeat(60))
    for (const r of liveResults.slice(0, 3)) {
      const snippet = r.snippet.replace("[CURRENT SESSION] ", "")
      console.log(`\n\u{1F4AC} ${snippet.slice(0, 400)}${snippet.length > 400 ? "..." : ""}`)
      console.log("\u2500".repeat(60))
    }
    if (liveResults.length > 3) {
      console.log(`  ... and ${liveResults.length - 3} more matches in current session`)
    }
    console.log()
  }

  // Display message results grouped by session
  if (messageResults.results.length > 0) {
    const bySession = groupBy(messageResults.results, (r) => r.session_id)

    for (const [sessionId, sessionResults] of bySession) {
      const first = sessionResults[0]
      if (first === undefined) continue
      const displayProject = first.cwd ? first.cwd : displayProjectPath(first.project_path)
      const relTime = formatRelativeTime(first.timestamp)
      const sessionDisplay = formatSessionId(sessionId, sessionTitles)

      console.log(
        `\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`,
      )
      console.log(`\u{1F4C1} ${sessionDisplay}  |  ${displayProject}  |  ${relTime}`)
      console.log(
        `\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`,
      )

      for (const r of sessionResults.slice(0, 3)) {
        const time = formatTime(r.timestamp)
        const icon = typeIcons[r.type] || "\u{1F4AC}"
        const role = r.type === "user" ? "User" : r.type === "assistant" ? "Assistant" : r.type
        const dupLine = (r as { duplicate_line?: number | null }).duplicate_line
        const lineDetail = r.line
          ? dupLine
            ? `, L${r.line}, also line ${dupLine}`
            : `, L${r.line}`
          : dupLine
            ? `, also line ${dupLine}`
            : ""
        console.log(`\n${icon} ${role} (${time}${lineDetail}):`)
        console.log("\u2500".repeat(60))
        if (r.snippet) {
          const highlighted = r.snippet.replace(/>>>/g, "\x1b[1m\x1b[33m").replace(/<<</g, "\x1b[0m")
          console.log(highlighted)
        } else if (r.content) {
          const content = r.content.slice(0, 300)
          console.log(content + (r.content.length > 300 ? "..." : ""))
        }
      }

      if (sessionResults.length > 3) {
        console.log(`\n  ... and ${sessionResults.length - 3} more matches in this session`)
      }
      if (first.whole_at) console.log(`\n  ${onlyWhatWasSaid(first.whole_at)}`)
      console.log()
    }
  }

  // Display content results
  if (contentResults.results.length > 0) {
    if (messageResults.results.length > 0) {
      console.log(`\n${"─".repeat(60)}`)
      console.log(`${BOLD}Other Content${RESET}\n`)
    }

    for (const r of contentResults.results) {
      const icon = typeIcons[r.content_type] || "\u{1F4C4}"
      const color = typeColors[r.content_type] || ""
      const relTime = formatRelativeTime(r.timestamp)

      const titleDisplay = r.title || r.source_id.slice(0, 20)
      const projectPart = r.project_path ? ` ${DIM}${displayProjectPath(r.project_path)}${RESET}` : ""

      console.log(
        `${icon} ${color}[${r.content_type}]${RESET} ${BOLD}${titleDisplay}${RESET}${projectPart} ${DIM}(${relTime})${RESET}`,
      )

      const highlighted = r.snippet.replace(/>>>/g, "\x1b[1m\x1b[33m").replace(/<<</g, "\x1b[0m")
      const indentedSnippet = highlighted
        .split("\n")
        .map((line) => `   ${line}`)
        .join("\n")
      console.log(indentedSnippet)
      console.log()
    }
  }

  // Display vault results (beads/docs/CLAUDE.md from the km vault) — see the
  // comment above `vaultMatches` for why raw mode needs this bucket too.
  if (vaultMatches.length > 0) {
    if (messageResults.results.length > 0 || contentResults.results.length > 0) {
      console.log(`\n${"─".repeat(60)}`)
    }
    console.log(`${BOLD}Vault${RESET}\n`)

    for (const v of vaultMatches) {
      const titleDisplay = v.title || v.name || v.fsPath || v.id
      const pathPart = v.fsPath ? ` ${DIM}${v.fsPath}${RESET}` : ""

      console.log(`\u{1F4D6} ${BOLD}${titleDisplay}${RESET}${pathPart}`)

      // vault-fts.ts's snippet() uses «»…, not the >>>/<<< markers content/
      // message snippets use — different delimiters, same highlight intent.
      const highlighted = v.snippet.replace(/«/g, "\x1b[1m\x1b[33m").replace(/»/g, "\x1b[0m")
      const indentedSnippet = highlighted
        .split("\n")
        .map((line) => `   ${line}`)
        .join("\n")
      console.log(indentedSnippet)
      console.log()
    }
  }

  const shownCount = messageResults.results.length + contentResults.results.length + vaultMatches.length
  if (total > limit) {
    console.log(`${DIM}(showing ${shownCount} of ${total} matches, use -n/--limit <num> to see more)${RESET}`)
  } else if (shownCount === limit && total === limit) {
    console.log(`${DIM}(showing ${shownCount} matches, use -n/--limit <num> to see more if needed)${RESET}`)
  }

  closeDb()
}

// ============================================================================
// Grep (regex search through raw session files)
// ============================================================================

const LONGEST_LINE_HELD = 64 << 20
const LOOK_UP_EVERY_MS = 200
const TOO_LONG = Symbol("a line over the limit")

function* linesOneAtATime(file: string): Generator<string | typeof TOO_LONG> {
  const fd = fs.openSync(file, "r")
  try {
    const decoder = new StringDecoder("utf8")
    const chunk = Buffer.allocUnsafe(1 << 20)
    let open = ""
    let tooLong = false
    const closed = (end: string) => {
      const line = tooLong || open.length + end.length > LONGEST_LINE_HELD ? TOO_LONG : open + end
      open = ""
      tooLong = false
      return line
    }
    for (let read = fs.readSync(fd, chunk); read > 0; read = fs.readSync(fd, chunk)) {
      const ended = decoder.write(chunk.subarray(0, read)).split("\n")
      const rest = ended.pop() ?? ""
      for (const line of ended) yield closed(line)
      tooLong ||= open.length + rest.length > LONGEST_LINE_HELD
      open = tooLong ? "" : open + rest
    }
    yield closed(decoder.end())
  } finally {
    fs.closeSync(fd)
  }
}

async function cmdGrep(
  pattern: string,
  options: { project?: string; limit?: number; session?: string; json?: boolean; sinceTime?: number },
): Promise<void> {
  const { project, limit = 50, session, json = false, sinceTime } = options
  const contextLines = 2
  const startedAt = Date.now()

  // `timeout` and an agent's shell end a command with SIGTERM.
  let stopped = false
  const stop = () => (stopped = true)
  process.once("SIGTERM", stop)

  // @i/20-search-and-memory/28427: in regex mode a scoped query must never
  // answer wider than asked. --session and --json reach this function now;
  // a --json caller gets one JSON envelope on stdout and nothing else, so the
  // prefaces go to stderr exactly as rawSearch does.
  const preface = (line: string) => (json ? console.error(line) : console.log(line))
  preface(`Searching for "${pattern}" in Claude conversations only (not Codex, Grok or Antigravity)...\n`)

  const regex = new RegExp(pattern, "i")
  interface GrepMatch {
    sessionFile: string
    sessionId: string
    timestamp: string
    type: string
    lineNumber: number
    context: string
    matchLine: string
  }
  const matches: GrepMatch[] = []
  const files: { sessionFile: string; relativePath: string; sessionId: string; changed: number }[] = []
  const unreadable: { file: string; reason: string }[] = []
  const notRead = (file: string, error: unknown) =>
    unreadable.push({ file, reason: (error as NodeJS.ErrnoException).code ?? String(error) })
  let filesSearched = 0
  // Files belonging to the requested session, counted before any other filter
  // so "no Claude transcript for this id" is distinguishable from "no hits".
  let sessionFilesSeen = 0

  for await (const sessionFile of findSessionFiles()) {
    const relativePath = path.relative(PROJECTS_DIR, sessionFile)
    const projectName = relativePath.split(path.sep)[0] || ""

    // One mapping, the indexer's own, derived once per file: parseSessionPath
    // is what names a transcript's session at index time, so the regex scan
    // both SCOPES and REPORTS by that identity. A subagent transcript's record
    // carries its parent's sessionId and its basename carries only the agent
    // name, so reading either of those would report the wrong session for the
    // file the scan actually read.
    const sessionInfo = parseSessionPath(relativePath, sessionFile)

    if (session) {
      if (sessionInfo.id !== session) continue
      sessionFilesSeen++
    }

    if (project && !projectName.toLowerCase().includes(project.toLowerCase())) {
      continue
    }

    // A file last written before the window holds no message from within it.
    try {
      const changed = fs.statSync(sessionFile).mtimeMs
      if (sinceTime !== undefined && changed < sinceTime) continue
      files.push({ sessionFile, relativePath, sessionId: sessionInfo.id, changed })
    } catch (error) {
      notRead(relativePath, error)
    }
  }
  files.sort((a, b) => b.changed - a.changed)

  let linesTooLong = 0
  let filesLeftOut = files.length
  let lookedUp = startedAt
  async function* untilStopped<T>(lines: Iterable<T>): AsyncGenerator<T> {
    for (const line of lines) {
      yield line
      if (Date.now() - lookedUp > LOOK_UP_EVERY_MS) {
        await setImmediate()
        lookedUp = Date.now()
      }
      if (stopped) return
    }
  }
  const search = async ({ sessionFile, relativePath, sessionId }: (typeof files)[number]) => {
    for await (const line of untilStopped(linesOneAtATime(sessionFile))) {
      if (line === TOO_LONG) {
        linesTooLong++
        continue
      }
      if (!line.trim()) continue

      try {
        const record = JSON.parse(line) as JsonlRecord
        // Apply the message window before a matching line can consume the cap.
        if (sinceTime !== undefined && !(new Date(record.timestamp || "").getTime() >= sinceTime)) continue
        const textContent = extractTextContent(record)
        if (!textContent || !regex.test(textContent)) continue

        const contentLines = hideKeys(textContent).split("\n")
        for await (const [j, contentLine] of untilStopped(contentLines.entries())) {
          if (!contentLine || !regex.test(contentLine)) continue

          const startIdx = Math.max(0, j - contextLines)
          const endIdx = Math.min(contentLines.length, j + contextLines + 1)
          const contextText = contentLines.slice(startIdx, endIdx).join("\n")

          matches.push({
            sessionFile: relativePath,
            sessionId,
            timestamp: record.timestamp || "",
            type: record.type || "unknown",
            lineNumber: j + 1,
            context: contextText,
            matchLine: contentLine,
          })

          if (matches.length >= limit) return
        }
      } catch {
        // Skip malformed JSON
      }
    }
  }
  for (const file of files) {
    try {
      await search(file)
      filesSearched++
      if (stopped || matches.length >= limit) break
    } catch (error) {
      notRead(file.relativePath, error)
    }
    filesLeftOut--
  }

  // A requested session with no Claude transcript is a refusal, never a wider
  // answer: regex mode scans Claude transcript files only, so a codex/grok/agy
  // id (or a typo) can never be answered here.
  if (session && sessionFilesSeen === 0) {
    console.error(
      `recall: no Claude transcript for session ${session} — regex mode scans Claude transcript files only ` +
        `(codex/grok/agy transcripts are not read here). Refusing rather than searching every session; ` +
        `use an indexed query for that provider.`,
    )
    process.exitCode = 1
    return
  }

  const durationMs = Date.now() - startedAt
  process.off("SIGTERM", stop)
  if (stopped) process.exitCode = 143
  const leftOut = [
    filesLeftOut > 0 &&
      `Stopped ${stopped ? "from outside" : `at ${limit} matches (-n for more)`}. Newest conversations first; not read to the end: ${filesLeftOut}`,
    ...unreadable.slice(0, 3).map(({ file, reason }) => `Couldn't be read: ${file} (${reason})`),
    unreadable.length > 3 && `Couldn't be read: ${unreadable.length - 3} more`,
    linesTooLong > 0 && `Lines over ${LONGEST_LINE_HELD >> 20} MB not searched: ${linesTooLong}`,
  ].filter((line) => line !== false)

  if (json) {
    console.log(
      JSON.stringify(
        {
          query: pattern,
          // Not the index's `provenance` envelope: regex mode scans transcript
          // files and judges no index, so claiming a provenance verdict here
          // would be a claim the run never made.
          mode: "regex",
          total: matches.length,
          filesSearched,
          filesLeftOut,
          unreadable,
          linesTooLong,
          stopped,
          durationMs,
          results: matches.map((m) => ({
            sessionId: m.sessionId,
            project: m.sessionFile.split(path.sep)[0] || "",
            timestamp: m.timestamp || null,
            type: m.type,
            lineNumber: m.lineNumber,
            snippet: m.context,
          })),
        },
        null,
        2,
      ),
    )
    return
  }

  if (matches.length === 0) {
    console.log([`No matches found for "${pattern}" in ${filesSearched} session files.`, ...leftOut].join("\n"))
    return
  }

  console.log(`Found ${matches.length} matches in ${filesSearched} files:\n`)
  if (leftOut.length > 0) console.log(`${leftOut.join("\n")}\n`)

  const bySession = groupBy(matches, (m) => m.sessionId)

  for (const [sessionId, sessionMatches] of bySession) {
    const firstMatch = sessionMatches[0]
    if (firstMatch === undefined) continue
    const displayProject = displayProjectPath(firstMatch.sessionFile.split(path.sep)[0] || "")
    const date = firstMatch.timestamp
      ? new Date(firstMatch.timestamp)
          .toISOString()
          .replace("T", " ")
          .replace(/\.\d+Z$/, "Z")
      : "unknown date"

    console.log(
      `\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`,
    )
    console.log(`\u{1F4C1} Session: ${sessionId.slice(0, 12)}...  |  Project: ${displayProject}  |  ${date}`)
    console.log(
      `\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501`,
    )

    for (const match of sessionMatches.slice(0, 5)) {
      const time = match.timestamp ? new Date(match.timestamp).toLocaleTimeString() : ""
      const role =
        match.type === "user" ? "\u{1F464} User" : match.type === "assistant" ? "\u{1F916} Assistant" : match.type

      console.log(`\n${role} (${time}):`)
      console.log("\u2500".repeat(60))
      console.log(highlightMatch(match.context, regex))
    }

    if (sessionMatches.length > 5) {
      console.log(`\n  ... and ${sessionMatches.length - 5} more matches in this session`)
    }
    console.log()
  }
}
