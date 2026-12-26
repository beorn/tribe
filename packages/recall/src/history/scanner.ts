/**
 * scanner.ts - Session file scanning, hook handling, and diagnostics
 *
 * Reads session JSONL files, parses messages, manages hook dedup state,
 * and runs memory system diagnostics/benchmarks.
 */

import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import {
  getDb,
  closeDb,
  PROJECTS_DIR,
  ftsSearchWithSnippet,
  searchAll,
  getAllSessionTitles,
  getIndexMeta,
} from "./db.ts"
import { HAB_SESSION_HABITAT_ROOT_ENV } from "tribe-wire/lib/hab-session-env"
import type { ContentType } from "./types.ts"
import { loadLlm, selectAvailableCheapModels, type LlmCostFields, type LlmCostCall } from "../lib/llm-backend.ts"
import { hideKeys } from "../lib/keys.ts"
import { log, THIRTY_DAYS_MS } from "./recall-shared.ts"
import { describeFreshness, judgeIndexFreshness, type IndexFreshness } from "../lib/staleness.ts"
import type { RecallSearchResult } from "./recall-shared.ts"
import { runInjectDelta, createTmpfileSeenStore, timeStep, type RunInjectDeltaResult } from "../lib/inject-core.ts"
import { recall, parseTimeToMs } from "./search.ts"
import { getVaultDbPath } from "./vault-fts.ts"
import { SYNTHESIS_PROMPT, raceLlmModels, formatResultsForLlm, type LlmRaceModelResult } from "./synthesize.ts"
import { CLAUDE_SESSION_ID_ENV } from "tribe-wire/lib/session-identity-env"
import type { DeadlineRecall } from "../lib/recall-deadline.ts"

// ============================================================================
// Transcript extraction
// ============================================================================

/**
 * Extract user/assistant messages from a JSONL transcript file.
 * Takes the last 200 lines and extracts text content.
 */
export function extractTranscriptMessages(transcriptPath: string): string | null {
  const content = fs.readFileSync(transcriptPath, "utf8")
  const lines = content.split("\n").filter(Boolean)
  const lastLines = lines.slice(-200)

  const messages: string[] = []

  for (const line of lastLines) {
    try {
      const entry = JSON.parse(line) as {
        type?: string
        message?: { content?: Array<{ type?: string; text?: string } | string> }
        content?: string | unknown[]
      }

      if (entry.type !== "user" && entry.type !== "assistant") continue

      let text = ""
      if (entry.message?.content) {
        text = entry.message.content
          .map((c) => {
            if (typeof c === "string") return c
            if (c && typeof c === "object" && "text" in c) return c.text
            return ""
          })
          .filter(Boolean)
          .join("\n")
      } else if (typeof entry.content === "string") {
        text = entry.content
      }

      if (text) {
        messages.push(`[${entry.type}]: ${hideKeys(text)}\n---`)
      }
    } catch {
      // Skip unparseable lines
    }
  }

  if (messages.length === 0) return null

  // Limit to ~12KB
  const joined = messages.join("\n")
  return joined.length > 12000 ? joined.slice(-12000) : joined
}

// ============================================================================
// Hook subcommand: search + return additionalContext JSON
// ============================================================================

export interface HookResult {
  skipped: boolean
  reason?: import("../lib/prompt-filter.ts").InjectSkipReason
  /** Each step skipped rather than waited on, and why (@ag/tribe/25071). Absent when nothing was skipped. */
  skippedSteps?: Record<string, string>
  /** Why nothing was injected after a search, and what was searched in how long (29480). */
  emptyReason?: Extract<import("../lib/prompt-filter.ts").InjectSkipReason, "no_results" | "all_seen" | "low_quality">
  searched?: string
  /** How the vault was searched, when it was: the hook's log row carries it (29487). */
  vaultQuery?: import("./vault-fts.ts").VaultQuery
  hookOutput?: {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit"
      additionalContext: string
    }
  }
}

/**
 * Run recall for a hook context: search + synthesize, return hook-formatted output.
 * Returns { skipped: true } for trivial prompts, { hookOutput } for results.
 * Throws on actual errors (fail loud).
 */
export async function hookRecall(
  prompt: string,
  opts: { steps?: Record<string, number>; recall?: typeof recall | DeadlineRecall } = {},
): Promise<HookResult> {
  const claudeSessionId = process.env[CLAUDE_SESSION_ID_ENV]
  const seenFile = claudeSessionId ? path.join(os.tmpdir(), `recall-hook-seen-${claudeSessionId}.json`) : null
  const store = timeStep(opts.steps, "seen_store", () => createTmpfileSeenStore(seenFile))
  const core = await runInjectDelta(prompt, store, {
    steps: opts.steps,
    // The hook line's --vault-db, resolved here at the hook's boundary and handed to every recall call: its recall
    // runs in a Worker the binding never reached (@cto 456e6e77).
    vaultDb: getVaultDbPath(),
    ...(opts.recall === undefined
      ? {}
      : {
          deps: {
            recall: opts.recall,
            ...("deriveVaultAnchor" in opts.recall ? { deriveVaultAnchor: opts.recall.deriveVaultAnchor } : {}),
          },
        }),
  })
  return hookResultFromCore(core)
}

/** The hook's result from one injection decision, carrying what its own log row says about it (29480). */
export function hookResultFromCore(core: RunInjectDeltaResult): HookResult {
  const skipped = core.skippedSteps ? { skippedSteps: core.skippedSteps } : {}
  if (core.skipped) return { skipped: true, reason: core.reason, ...skipped }
  return {
    skipped: false,
    ...skipped,
    ...(core.emptyRecallReason === undefined ? {} : { emptyReason: core.emptyRecallReason }),
    ...(core.searched === undefined ? {} : { searched: core.searched }),
    ...(core.vaultQuery === undefined ? {} : { vaultQuery: core.vaultQuery }),
    hookOutput: {
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: core.additionalContext },
    },
  }
}

// ============================================================================
// Review / Diagnostics
// ============================================================================

export interface BlockedRebuildInfo {
  actor: string
  reason: string
  at: string
}

export interface ReviewResult {
  indexHealth: {
    sessions: number
    messages: number
    beads: number
    sessionMemory: number
    projectMemory: number
    docs: number
    claudeMd: number
    dbSizeBytes: number
    lastRebuild: string | null
    isStale: boolean
    /**
     * The root, window and age behind `isStale` — the same judgeIndexFreshness
     * verdict `recall search` reports as `provenance`, so the two instruments
     * cannot disagree about one stamp and a stale answer names what it judged
     * (@ag/recall/27930).
     */
    freshness: IndexFreshness
    blockedRebuild?: BlockedRebuildInfo | null
  }
  hookConfig: {
    userPromptSubmitConfigured: boolean
    sessionEndConfigured: boolean
    recallHookConfigured: boolean
    rememberHookConfigured: boolean
    sessionMemoryFiles: number
    /**
     * Whether a local `.claude/settings.json` exists at the checked root. When
     * false, the `*Configured` booleans mean UNKNOWN-for-this-root, NOT
     * globally absent: this root simply has no local hook config (e.g. a clean
     * integration clone), while ag/profile hooks may be configured elsewhere.
     */
    localConfigPresent: boolean
    /** The settings.json path that was probed (so a caller sees WHERE it looked). */
    localConfigPath: string
  }
  searchBenchmarks: {
    query: string
    resultCount: number
    latencyMs: number
    avgSnippetLength: number
    uniqueSessions: number
    hasTitles: boolean
  }[]
  recallTest:
    | ({
        query: string
        synthesisOk: boolean
        synthesisLength: number
        calls?: LlmCostCall[]
        durationMs: number
        resultCount: number
        uniqueSessions: number
      } & Partial<LlmCostFields>)
    | null
  llmRaceBenchmark: {
    models: string[]
    queries: number
    results: ({
      query: string
      searchMs: number
      winner: string | null
      timedOut: boolean
      totalMs: number
      perModel: LlmRaceModelResult[]
      calls: LlmCostCall[]
    } & LlmCostFields)[]
    summary: {
      winsByModel: Record<string, number>
      timeoutCount: number
      timeoutPct: number
      p50Ms: number
      p95Ms: number
      avgSearchMs: number
      avgLlmMs: number
      total: LlmCostFields
      average: LlmCostFields
    }
  } | null
  recommendations: string[]
}

/**
 * Run a full diagnostic review of the memory system.
 *
 * Checks index health, hook configuration, search quality, and recall synthesis.
 * Returns a structured ReviewResult with actionable recommendations.
 *
 * @param projectRoot - Absolute path to the project root (for finding settings.json)
 */
export interface ReviewOptions {
  /** Explicit consent for metered model routes in the optional LLM benchmarks. */
  allowMetered?: boolean
  /**
   * Skip every LLM-bound stage (the recall synthesis test + the multi-model
   * race benchmark). Used by the default `recall status` so chief recovery
   * gets bounded index/hook diagnostics without blocking 20s+ on provider
   * round-trips. Opt back in with `recall status --bench`.
   */
  skipLlm?: boolean
  /**
   * Skip the four FTS search benchmarks (the `"bug fix"`, `"inline edit"`,
   * `"test" (1d)` and `project knowledge` searches). Independent of {@link skipLlm}:
   * a caller that wants index/hook diagnostics but not the search probes sets
   * this. Skipping yields an EMPTY `searchBenchmarks` plus one explicit
   * "skipped" recommendation — never a zero result read as an empty index.
   */
  skipSearchBenchmarks?: boolean
  /**
   * The vault the live recall test searches: `--vault-db`, resolved by the caller at its boundary; null searches none.
   * recall() reads no binding of its own (@cto 456e6e77).
   */
  vaultDb: string | null
}

/**
 * Check whether the automated `recall-index` service schedule is held or stopped
 * by an operator or supervisor override (@ag/recall/27860).
 */
export function getBlockedRebuildInfo(projectRoot?: string): BlockedRebuildInfo | null {
  const candidatePaths = [
    projectRoot
      ? path.resolve(projectRoot, "..", "main.hab", "state", "units", "recall-index", "overrides.json")
      : null,
    projectRoot ? path.resolve(projectRoot, "main.hab", "state", "units", "recall-index", "overrides.json") : null,
    process.env[HAB_SESSION_HABITAT_ROOT_ENV]
      ? path.resolve(process.env[HAB_SESSION_HABITAT_ROOT_ENV], "state", "units", "recall-index", "overrides.json")
      : null,
    process.env.HAB_DIR ? path.resolve(process.env.HAB_DIR, "state", "units", "recall-index", "overrides.json") : null,
    "/hh/main.hab/state/units/recall-index/overrides.json",
  ].filter((p): p is string => Boolean(p))

  for (const p of candidatePaths) {
    try {
      if (!fs.existsSync(p)) continue
      const raw = fs.readFileSync(p, "utf8")
      const parsed = JSON.parse(raw) as {
        deltas?: Array<{ field?: string; value?: string; actor?: string; reason?: string; at?: string }>
      }
      const runLevelDeltas = (parsed.deltas ?? []).filter((d) => d.field === "runLevel")
      const latest = runLevelDeltas.at(-1)
      if (latest && latest.value === "stopped" && latest.actor) {
        return {
          actor: latest.actor,
          reason: latest.reason ?? "rebuild stopped",
          at: latest.at ?? "",
        }
      }
    } catch {
      // silent-fallback-allow: unreadable overrides file or missing habitat state defaults to null
    }
  }
  return null
}

export async function reviewMemorySystem(projectRoot: string, opts: ReviewOptions): Promise<ReviewResult> {
  const startTime = Date.now()
  const skipLlm = opts.skipLlm ?? false
  const skipSearchBenchmarks = opts.skipSearchBenchmarks ?? false
  log(`review: starting diagnostics for ${projectRoot}${skipLlm ? " (bounded — LLM stages skipped)" : ""}`)
  const recommendations: string[] = []

  // ── Index Health ──────────────────────────────────────────────────────
  log(`review: checking index health...`)
  const db = getDb()
  let indexHealth: ReviewResult["indexHealth"]
  try {
    const sessions = (db.prepare("SELECT COUNT(*) as n FROM sessions").get() as { n: number }).n ?? 0
    const messages = (db.prepare("SELECT COUNT(*) as n FROM messages").get() as { n: number }).n ?? 0

    // Content table counts by type
    const contentCounts = db.prepare("SELECT content_type, COUNT(*) as n FROM content GROUP BY content_type").all() as {
      content_type: string
      n: number
    }[]
    const countByType = new Map(contentCounts.map((r) => [r.content_type, r.n]))

    const beads = countByType.get("bead") ?? 0
    const sessionMemory = countByType.get("session_memory") ?? 0
    const projectMemory = countByType.get("project_memory") ?? 0
    const docs = countByType.get("doc") ?? 0
    const claudeMd = countByType.get("claude_md") ?? 0

    // DB file size
    let dbSizeBytes = 0
    try {
      const { DB_PATH } = await import("./db")
      dbSizeBytes = fs.statSync(DB_PATH).size
    } catch {
      // ignore
    }

    // Last rebuild time
    const lastRebuild = getIndexMeta(db, "last_rebuild") ?? null
    // ONE verdict, from the same judgeIndexFreshness `recall search` classifies
    // with. This used to carry its own hard-coded window (1h) on the same field,
    // so status read "fresh" while search read "stale" for one stamp
    // (@ag/recall/27930).
    const freshness = judgeIndexFreshness(lastRebuild)
    const isStale = freshness.provenance !== "complete"
    const blockedRebuild = isStale ? getBlockedRebuildInfo(projectRoot) : null

    indexHealth = {
      sessions,
      messages,
      beads,
      sessionMemory,
      projectMemory,
      docs,
      claudeMd,
      dbSizeBytes,
      lastRebuild,
      isStale,
      freshness,
      ...(blockedRebuild ? { blockedRebuild } : {}),
    }

    // Index health recommendations — the parenthetical is the verdict's own root
    // and window (describeFreshness), so "stale" says what it judged.
    if (isStale) {
      const remedy = blockedRebuild
        ? `rebuild is blocked by ${blockedRebuild.actor} (${blockedRebuild.reason})`
        : "run `bun recall index --incremental`"
      recommendations.push(`Index is stale (${describeFreshness(freshness)}) — ${remedy}`)
    }
    if (sessions === 0) {
      recommendations.push("No sessions indexed — run `bun recall index` to build the index")
    }
  } finally {
    closeDb()
  }

  log(
    `review: index has ${indexHealth.sessions} sessions, ${indexHealth.messages} messages, ${indexHealth.beads} beads, ${indexHealth.docs} docs`,
  )

  // ── Hook Configuration ────────────────────────────────────────────────
  log(`review: checking hook configuration...`)
  const hookConfig = checkHookConfig(projectRoot, recommendations)

  // ── Search Benchmarks ─────────────────────────────────────────────────
  const benchmarkQueries = [
    { query: "bug fix", label: '"bug fix"' },
    { query: "inline edit", label: '"inline edit"' },
    { query: "test", label: '"test" (1d)', since: "1d" },
    {
      query: "refactor",
      label: "project knowledge",
      types: ["doc", "llm_research", "project_memory", "claude_md"] as ContentType[],
    },
  ]

  const searchBenchmarks: ReviewResult["searchBenchmarks"] = []
  let benchmarkFailures = 0
  if (skipSearchBenchmarks) {
    // Bounded mode: the four searches are skipped and SAID so — an empty array must never read as "no results".
    log(`review: skipping ${benchmarkQueries.length} search benchmarks (bounded mode)`)
    recommendations.push(
      `Search benchmarks skipped (bounded mode) — all ${benchmarkQueries.length} FTS searches were not run; use \`recall status --bench\` to run them`,
    )
  } else {
    log(`review: running ${benchmarkQueries.length} search benchmarks...`)
    for (const bq of benchmarkQueries) {
      try {
        searchBenchmarks.push(runSearchBenchmark(bq.query, bq.label, bq.since, bq.types))
      } catch (error) {
        // NO SILENT ZEROS: a failed query names itself and its error, contributes NO row, and (below) withholds
        // the probes' yield lines instead of counting as an empty result.
        benchmarkFailures++
        const detail = error instanceof Error ? error.message : String(error)
        log(`review: search benchmark ${bq.label} FAILED: ${detail}`)
        recommendations.push(`Search benchmark ${bq.label} failed: ${detail} — it is excluded, not counted as 0`)
      }
    }
  }

  // The probes' yield lines, computed only over a complete, successful cohort.
  if (!skipSearchBenchmarks && benchmarkFailures === 0 && searchBenchmarks.length > 0) {
    recommendations.push(...benchmarkRecommendations(searchBenchmarks))
  }

  // ── Recall Quality Test ───────────────────────────────────────────────
  let recallTest: ReviewResult["recallTest"] = null
  const reviewLlm = skipLlm ? null : await loadLlm({ allowMetered: opts.allowMetered })
  if (skipLlm) {
    log(`review: skipping live LLM synthesis test (bounded mode)`)
  } else {
    log(`review: testing recall quality with live LLM synthesis...`)
    try {
      const testQuery = "inline edit"
      const startTime = Date.now()
      const result = await recall(testQuery, {
        limit: 5,
        timeout: 8000,
        vaultDb: opts.vaultDb,
        deps: { llm: reviewLlm ?? undefined },
        allowMetered: opts.allowMetered,
      })
      const durationMs = Date.now() - startTime
      const uniqueSessions = new Set(result.results.map((r) => r.sessionId)).size

      recallTest = {
        query: testQuery,
        synthesisOk: result.synthesis !== null && result.synthesis.length > 0,
        synthesisLength: result.synthesis?.length ?? 0,
        calls: result.calls,
        ...(reviewLlm ? reviewLlm.serializeCost(reviewLlm.deserializeCost(result)) : {}),
        durationMs,
        resultCount: result.results.length,
        uniqueSessions,
      }

      // Recall quality recommendations
      if (!recallTest.synthesisOk) {
        const exclusions = result.synthesisFailure?.excludedProviders ?? []
        const reason =
          exclusions.length > 0
            ? exclusions.map((entry) => `${entry.modelId} (${entry.provider}): ${entry.reason}`).join("; ")
            : (result.synthesisFailure?.summary ??
              `no synthesized answer for "${testQuery}" from ${result.results.length} lexical results`)
        recommendations.push(`LLM synthesis failed — ${reason}`)
      } else {
        if (recallTest.synthesisLength < 50) {
          recommendations.push(`Synthesis too short (${recallTest.synthesisLength} chars) — may not be useful`)
        } else if (recallTest.synthesisLength > 2000) {
          recommendations.push(`Synthesis too long (${recallTest.synthesisLength} chars) — consider reducing --limit`)
        }
        if (durationMs > 8000) {
          recommendations.push(`Synthesis is slow (${(durationMs / 1000).toFixed(1)}s) — consider reducing --limit`)
        }
        if (
          recallTest.synthesisOk &&
          recallTest.synthesisLength >= 50 &&
          recallTest.synthesisLength <= 2000 &&
          durationMs <= 8000
        ) {
          const cost = reviewLlm
            ? reviewLlm.formatCostColumns(reviewLlm.deserializeCost(recallTest))
            : "charged unknown; list-equivalent unknown (no LLM backend)"
          recommendations.push(
            `Synthesis working — ${recallTest.synthesisLength} chars in ${(durationMs / 1000).toFixed(1)}s (${cost})`,
          )
        }
      }
    } catch (error) {
      recommendations.push(`Recall test failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ── LLM Race Benchmark ─────────────────────────────────────────────────
  let llmRaceBenchmark: ReviewResult["llmRaceBenchmark"] = null
  if (skipLlm) {
    log(`review: skipping LLM race benchmark (bounded mode)`)
    recommendations.push("Bounded status: LLM checks skipped — run `recall status --bench` to benchmark providers")
  }
  const raceSelection = reviewLlm ? selectAvailableCheapModels(reviewLlm, { limit: 2, order: "registry" }) : null
  const raceModels = raceSelection?.models ?? []
  if (!skipLlm && !reviewLlm) {
    recommendations.push("LLM backend unavailable (TRIBE_LLM_DIR unset or failed) — race benchmark skipped")
  }

  if (!skipLlm && reviewLlm && raceModels.length > 0) {
    log(`review: running LLM race benchmark...`)
    const raceQueries = ["inline edit", "bug fix", "refactor", "test failure", "keyboard input"]
    const raceTimeoutMs = 10000 // generous for benchmarking
    const raceResults: NonNullable<ReviewResult["llmRaceBenchmark"]>["results"] = []

    for (const q of raceQueries) {
      try {
        // Do a quick FTS5 search to build context
        const searchStart = Date.now()
        const db = getDb()
        const msgResults = ftsSearchWithSnippet(db, q, {
          limit: 10,
          sinceTime: Date.now() - THIRTY_DAYS_MS,
          snippetTokens: 200,
        })
        const contentResults = searchAll(db, q, {
          limit: 10,
          types: ["bead", "session_memory", "doc", "llm_research"] as ContentType[],
          snippetTokens: 200,
        })
        closeDb()
        const searchMs = Date.now() - searchStart

        // Build minimal results for context
        const sessionTitles = getAllSessionTitles()
        // 29981: omit collapsedCopyLocations — review-race fakeResults, not the --json page.
        const fakeResults: RecallSearchResult[] = [
          ...msgResults.results.slice(0, 5).map((r) => ({
            type: "message" as ContentType,
            sessionId: r.session_id,
            sessionTitle: sessionTitles.get(r.session_id) ?? null,
            timestamp: r.timestamp,
            snippet: r.snippet || r.content?.slice(0, 300) || "",
            rank: r.rank,
          })),
          ...contentResults.results.slice(0, 3).map((r) => ({
            type: r.content_type as ContentType,
            sessionId: r.source_id,
            sessionTitle: r.title ?? null,
            timestamp: r.timestamp,
            snippet: r.snippet || r.content.slice(0, 300),
            rank: r.rank,
          })),
        ]

        if (fakeResults.length === 0) {
          log(`review: race benchmark skipping "${q}" — no search results`)
          continue
        }

        const context = formatResultsForLlm(q, fakeResults)
        log(
          `review: racing "${q}" context=${context.length} chars across [${raceModels.map((m) => m.modelId).join(", ")}]`,
        )

        const race = await raceLlmModels(context, SYNTHESIS_PROMPT, raceModels, raceTimeoutMs, reviewLlm ?? undefined, {
          allowMetered: opts.allowMetered,
        })

        raceResults.push({
          query: q,
          searchMs,
          winner: race.winner,
          timedOut: race.timedOut,
          totalMs: race.totalMs,
          perModel: race.perModel,
          calls: race.calls,
          ...reviewLlm.serializeCost(reviewLlm.deserializeCost(race)),
        })

        log(
          `review: "${q}" → ${race.winner ?? "TIMEOUT"} in ${race.totalMs}ms [${race.perModel.map((m) => `${m.model}=${m.ms}ms(${m.status})`).join(", ")}]`,
        )
      } catch (err) {
        log(`review: race benchmark error for "${q}": ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (raceResults.length > 0) {
      // Compute summary stats
      const winsByModel: Record<string, number> = {}
      for (const r of raceResults) {
        if (r.winner) {
          winsByModel[r.winner] = (winsByModel[r.winner] ?? 0) + 1
        }
      }

      const timeoutCount = raceResults.filter((r) => r.timedOut).length

      const allLlmMs = raceResults.map((r) => r.totalMs).sort((a, b) => a - b)

      const total = reviewLlm.aggregateCosts(
        raceResults.flatMap((r) => r.calls).map((call) => reviewLlm.resolveResponseCost(call)),
      )
      llmRaceBenchmark = {
        models: raceModels.map((m) => m.modelId),
        queries: raceResults.length,
        results: raceResults,
        summary: {
          winsByModel,
          timeoutCount,
          timeoutPct: Math.round((timeoutCount / raceResults.length) * 100),
          p50Ms: percentile(allLlmMs, 50),
          p95Ms: percentile(allLlmMs, 95),
          avgSearchMs: Math.round(raceResults.reduce((s, r) => s + r.searchMs, 0) / raceResults.length),
          avgLlmMs: Math.round(raceResults.reduce((s, r) => s + r.totalMs, 0) / raceResults.length),
          total: reviewLlm.serializeCost(total),
          average: reviewLlm.serializeCost(reviewLlm.averageCost(total, raceResults.length)),
        },
      }

      // Recommendations based on benchmark
      if (llmRaceBenchmark.summary.timeoutPct > 50) {
        recommendations.push(
          `LLM race: ${llmRaceBenchmark.summary.timeoutPct}% timeouts at ${raceTimeoutMs}ms — providers are slow`,
        )
      }
      if (llmRaceBenchmark.summary.p95Ms > 8000) {
        recommendations.push(
          `LLM race P95: ${(llmRaceBenchmark.summary.p95Ms / 1000).toFixed(1)}s — consider making raw mode the default`,
        )
      }
      const topWinner = Object.entries(winsByModel).sort((a, b) => b[1] - a[1])[0]
      if (topWinner) {
        recommendations.push(
          `LLM race winner: ${topWinner[0]} won ${topWinner[1]}/${raceResults.length} (P50=${(llmRaceBenchmark.summary.p50Ms / 1000).toFixed(1)}s, P95=${(llmRaceBenchmark.summary.p95Ms / 1000).toFixed(1)}s)`,
        )
      }
    }
  } else if (!skipLlm && reviewLlm) {
    // Backend loaded but no cheap providers were available — genuinely a config
    // gap. In bounded mode (skipLlm) we never loaded a backend, so stay quiet.
    if (!raceSelection?.failure) {
      throw new Error("LLM race model selection returned no models without an exhaustive failure report")
    }
    recommendations.push(`LLM race benchmark unavailable — ${raceSelection.failure}`)
  }

  log(`review: completed in ${Date.now() - startTime}ms — ${recommendations.length} recommendations`)

  return {
    indexHealth,
    hookConfig,
    searchBenchmarks,
    recallTest,
    llmRaceBenchmark,
    recommendations,
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────

function percentile(sorted: number[], pct: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.ceil((pct / 100) * sorted.length) - 1
  const value = sorted[Math.max(0, idx)]
  if (value === undefined) throw new Error(`Percentile ${pct} resolved outside ${sorted.length} sorted values`)
  return value
}

export function checkHookConfig(projectRoot: string, recommendations: string[]): ReviewResult["hookConfig"] {
  const settingsPath = path.join(projectRoot, ".claude", "settings.json")
  const localConfigPresent = fs.existsSync(settingsPath)
  let userPromptSubmitConfigured = false
  let sessionEndConfigured = false

  try {
    const raw = fs.readFileSync(settingsPath, "utf8")
    const settings = JSON.parse(raw) as {
      hooks?: Record<string, unknown[]>
    }
    if (settings.hooks) {
      userPromptSubmitConfigured = "UserPromptSubmit" in settings.hooks
      sessionEndConfigured = "SessionEnd" in settings.hooks
    }
  } catch {
    // Distinguish "no local config at this root" (the clean/temp-root shape —
    // unknown, not absent: profile hooks may live elsewhere) from a present but
    // unreadable/malformed file.
    recommendations.push(
      localConfigPresent
        ? `Could not read ${settingsPath} — hook config unknown (present but unreadable/malformed)`
        : `No local .claude/settings.json at ${projectRoot} — hook config UNKNOWN for this root, not absent ` +
            `(ag/profile hooks may be configured elsewhere). Run from the live repo root to check local hooks.`,
    )
  }

  // Only flag "not configured" when there IS a local config to judge against —
  // otherwise the booleans are unknown-not-absent (see localConfigPresent).
  if (localConfigPresent && !userPromptSubmitConfigured) {
    recommendations.push("UserPromptSubmit hook not configured — auto-recall is disabled")
  }
  if (localConfigPresent && !sessionEndConfigured) {
    recommendations.push("SessionEnd hook not configured — session lessons won't be saved")
  }

  // Check hook commands point to recall.ts
  let recallHookConfigured = false
  let rememberHookConfigured = false
  try {
    const raw = fs.readFileSync(settingsPath, "utf8")
    const settings = JSON.parse(raw) as {
      hooks?: Record<string, { hooks?: { command?: string }[] }[]>
    }
    const hookEntries = settings.hooks ?? {}
    for (const entry of hookEntries.UserPromptSubmit ?? []) {
      for (const h of entry.hooks ?? []) {
        if (h.command?.includes("recall.ts hook")) recallHookConfigured = true
      }
    }
    for (const entry of hookEntries.SessionEnd ?? []) {
      for (const h of entry.hooks ?? []) {
        if (h.command?.includes("recall.ts remember")) rememberHookConfigured = true
      }
    }
  } catch {
    // Already reported above
  }

  // Also check shell-based hooks (e.g., .claude/hooks/session-start.sh)
  // that run recall.ts index/summarize as an alternative to JSON hooks
  if (!recallHookConfigured || !rememberHookConfigured) {
    const hooksDir = path.join(projectRoot, ".claude", "hooks")
    try {
      if (fs.existsSync(hooksDir)) {
        for (const entry of fs.readdirSync(hooksDir)) {
          const hookPath = path.join(hooksDir, entry)
          try {
            const content = fs.readFileSync(hookPath, "utf8")
            if (content.includes("recall.ts index")) recallHookConfigured = true
            if (content.includes("recall.ts summarize")) rememberHookConfigured = true
          } catch {
            // Skip unreadable files
          }
        }
      }
    } catch {
      // Skip if hooks dir doesn't exist
    }
  }

  if (userPromptSubmitConfigured && !recallHookConfigured) {
    recommendations.push("UserPromptSubmit hook exists but doesn't call recall.ts hook")
  }
  // NOT a defect, and NOT a recommendation: `cmdRemember` is manual-only BY DESIGN.
  // `dispatchHook` deliberately never calls it (c954ecba4, 2026-07-17) because it runs
  // an untimed LLM call, a git spawn, and retro-bead creation with NO per-day lock —
  // wiring it to SessionEnd would fire all three on every session exit. That commit
  // also fixed the docstrings that used to claim it was hook-driven, and pinned the
  // real event->command table with tests, precisely so this stays visible.
  //
  // Reporting it as a shortfall costs real time: on 2026-08-01 a chief read this row
  // plus the "0 session memory files" one below as evidence that recall was broken,
  // and spent part of a migration investigating a deliberate design decision.
  // Say what is true — it is off on purpose, and the precondition for turning it on
  // is cost + locking, not configuration.
  if (sessionEndConfigured && !rememberHookConfigured) {
    recommendations.push(
      "SessionEnd does not call recall.ts remember — MANUAL-ONLY BY DESIGN (c954ecba4: " +
        "untimed LLM call + git spawn + retro-bead creation, no per-day lock). " +
        "Rewiring requires addressing cost + locking first. No action needed.",
    )
  }

  // Count session memory files
  let sessionMemoryFiles = 0
  const memorySessionsDir = findMemorySessionsDir(projectRoot)
  if (memorySessionsDir) {
    try {
      const entries = fs.readdirSync(memorySessionsDir)
      sessionMemoryFiles = entries.filter((e) => e.endsWith(".md")).length
    } catch {
      // ignore
    }
  }

  // Zero here is the EXPECTED steady state, not a symptom. Session memory files are
  // written only by `cmdRemember`, which is manual-only by design (see the note above),
  // so "SessionEnd hook may not be firing" was a confident wrong diagnosis: the hook
  // fires, it simply never had this job. Report the fact and its cause together —
  // a count without its explanation is what sends a reader chasing a non-defect.
  if (sessionMemoryFiles === 0) {
    recommendations.push(
      "0 session memory files — EXPECTED: they are written only by `recall remember`, " +
        "which is manual-only (c954ecba4). Run it by hand to produce one; the SessionEnd " +
        "hook is not supposed to.",
    )
  }

  return {
    userPromptSubmitConfigured,
    sessionEndConfigured,
    recallHookConfigured,
    rememberHookConfigured,
    sessionMemoryFiles,
    localConfigPresent,
    localConfigPath: settingsPath,
  }
}

/**
 * Find the memory/sessions/ directory for this project.
 * Claude stores project data in ~/.claude/projects/<encoded-path>/
 */
function findMemorySessionsDir(projectRoot: string): string | null {
  // Encode project path the way Claude does it: replace / with -
  const encodedPath = projectRoot.replace(/\//g, "-")
  const candidates = [
    path.join(PROJECTS_DIR, encodedPath, "memory", "sessions"),
    // Also check directly under the project's .claude dir
    path.join(projectRoot, ".claude", "memory", "sessions"),
  ]

  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir
  }
  return null
}

/**
 * What status says about the four canned FTS probes: yield and latency only (@ag/recall/three-dark-search-paths
 * acceptance 6; @chief 2026-10-15). Result volume, session spread and speed measure no relevance, so no line here calls
 * them search quality; what the probes found and how long they took is in searchBenchmarks itself.
 */
export function benchmarkRecommendations(benchmarks: ReviewResult["searchBenchmarks"]): string[] {
  const totalResults = benchmarks.reduce((sum, b) => sum + b.resultCount, 0)
  if (totalResults === 0) return ["All benchmark queries returned 0 results — index may be empty or corrupt"]
  const allFromOneSession = benchmarks.every((b) => b.uniqueSessions <= 1 && b.resultCount > 0)
  return allFromOneSession ? ["Results only from 1 session per query — index may be incomplete"] : []
}

function runSearchBenchmark(
  query: string,
  label: string,
  since?: string,
  types?: ContentType[],
): ReviewResult["searchBenchmarks"][number] {
  const db = getDb()
  try {
    const startTime = Date.now()

    const sinceTime = since ? (parseTimeToMs(since) ?? undefined) : Date.now() - THIRTY_DAYS_MS

    if (types) {
      // Content-only search
      const results = searchAll(db, query, {
        limit: 20,
        sinceTime,
        types,
        snippetTokens: 200,
      })
      const latencyMs = Date.now() - startTime
      const snippetLengths = results.results.map((r) => r.snippet.length)
      const avgSnippetLength =
        snippetLengths.length > 0 ? Math.round(snippetLengths.reduce((a, b) => a + b, 0) / snippetLengths.length) : 0
      const uniqueSessions = new Set(results.results.map((r) => r.source_id)).size

      return {
        query: label,
        resultCount: results.total,
        latencyMs,
        avgSnippetLength,
        uniqueSessions,
        hasTitles: results.results.some((r) => r.title !== null),
      }
    }

    // Message search
    const msgResults = ftsSearchWithSnippet(db, query, {
      limit: 20,
      sinceTime,
      snippetTokens: 200,
    })
    const latencyMs = Date.now() - startTime

    // Get session titles for title check
    const sessionTitles = getAllSessionTitles()
    const snippetLengths = msgResults.results.map((r) => r.snippet.length)
    const avgSnippetLength =
      snippetLengths.length > 0 ? Math.round(snippetLengths.reduce((a, b) => a + b, 0) / snippetLengths.length) : 0
    const uniqueSessions = new Set(msgResults.results.map((r) => r.session_id)).size
    const hasTitles = msgResults.results.some((r) => sessionTitles.get(r.session_id) !== undefined)

    return {
      query: label,
      resultCount: msgResults.total,
      latencyMs,
      avgSnippetLength,
      uniqueSessions,
      hasTitles,
    }
  } finally {
    closeDb()
  }
}
