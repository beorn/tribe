/**
 * Watchlist CLI verbs for the canonical `tribe-wire` CLI.
 *
 * Manages the GitHub issues/PRs watched by Tribe's GitHub watchlist poller (repo-wide watching was removed in #43637):
 *   - `tribe watch add <target> [--owner <seat>] [--operator] [--interval <duration|off>] [--json]`
 *   - `tribe watch list [--json]`
 *   - `tribe watch remove <target> [--json]`
 */
import type { Command } from "@silvery/commander"
import {
  addGitHubWatchEntry,
  formatWatchInterval,
  GITHUB_WATCHLIST_MAX_ITEMS,
  parseWatchIntervalDuration,
  readGitHubWatchlist,
  removeGitHubWatchEntry,
  resolveDefaultWatchOwner,
  resolveGitHubWatchlistPath,
} from "../lib/github-watchlist.ts"
import { writeJsonStdout } from "./json-output.ts"

export { resolveDefaultWatchOwner }

export function registerWatchCommands(program: Command): void {
  const watch = program.command("watch").description("Manage GitHub issues/PRs monitored by Tribe")

  watch
    .command("add")
    .description("Add or update a GitHub issue or PR on the watchlist")
    .argument("<target>", "GitHub issue or PR URL or shorthand (owner/repo#123 or https://github.com/...)")
    .option("--owner <seat>", "Owning seat that receives activity notifications (defaults to current seat)")
    .option("--operator", "Also notify @chief/chat when the operator follows this target", false)
    .option(
      "--interval <duration|off>",
      'Read this item at most once per duration (90m, 24h, 1d); "off" clears a per-item cadence',
    )
    .option("--json", "Emit machine-readable JSON", false)
    .action(async (target: string, opts: { owner?: string; operator?: boolean; json?: boolean; interval?: string }) => {
      try {
        const owner = opts.owner?.trim() || resolveDefaultWatchOwner()
        const path = resolveGitHubWatchlistPath()
        const cadence = opts.interval === undefined ? undefined : parseWatchIntervalDuration(opts.interval)
        const result = addGitHubWatchEntry(path, {
          target,
          owner,
          operatorFollows: Boolean(opts.operator),
          ...(cadence === undefined ? {} : { pollIntervalMs: cadence }),
        })
        if (opts.json) {
          await writeJsonStdout({
            ok: true,
            action: result.action,
            entry: result.entry,
            path,
          })
          return
        }
        const opSuffix = result.entry.operatorFollows ? ", operator: @chief/chat" : ""
        const cadenceSuffix =
          result.entry.pollIntervalMs === undefined
            ? ""
            : `, interval ${formatWatchInterval(result.entry.pollIntervalMs)}`
        const verb = result.action === "added" ? "Watching" : "Updated watch"
        process.stdout.write(
          `${verb} ${result.entry.target} (owner: ${result.entry.owner}${opSuffix}${cadenceSuffix})\n`,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (opts.json) {
          await writeJsonStdout({ ok: false, error: message })
        } else {
          process.stderr.write(`tribe watch add: ${message}\n`)
        }
        process.exitCode = 1
      }
    })

  watch
    .command("list")
    .description("List watched GitHub repos and issues/PRs")
    .option("--json", "Emit machine-readable JSON", false)
    .action(async (opts: { json?: boolean }) => {
      try {
        const path = resolveGitHubWatchlistPath()
        const state = readGitHubWatchlist(path)
        const itemCount = state.entries.filter((entry) => entry.kind === "item").length
        if (opts.json) {
          await writeJsonStdout({
            path,
            count: state.entries.length,
            itemCount,
            maxItems: GITHUB_WATCHLIST_MAX_ITEMS,
            entries: state.entries,
          })
          return
        }
        if (state.entries.length === 0) {
          process.stdout.write(
            `No GitHub watchlist entries in ${path} (0/${GITHUB_WATCHLIST_MAX_ITEMS} items). ` +
              `Add one with: tribe watch add <url-or-repo> --owner <seat>\n`,
          )
          return
        }
        for (const entry of state.entries) {
          const opSuffix = entry.operatorFollows ? " +operator(@chief/chat)" : ""
          const cadence =
            entry.pollIntervalMs === undefined ? "" : `\tinterval ${formatWatchInterval(entry.pollIntervalMs)}`
          process.stdout.write(
            `${entry.target}\t${entry.kind}\t${entry.owner}${opSuffix}\tadded ${entry.addedAt}${cadence}\n`,
          )
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (opts.json) {
          await writeJsonStdout({ ok: false, error: message })
        } else {
          process.stderr.write(`tribe watch list: ${message}\n`)
        }
        process.exitCode = 1
      }
    })

  watch
    .command("remove")
    .description("Stop watching a GitHub repo, issue, or PR")
    .argument("<target>", "GitHub URL or shorthand to remove")
    .option("--json", "Emit machine-readable JSON", false)
    .action(async (target: string, opts: { json?: boolean }) => {
      try {
        const path = resolveGitHubWatchlistPath()
        const result = removeGitHubWatchEntry(path, target)
        if (opts.json) {
          await writeJsonStdout({
            ok: true,
            removed: result.removed,
            path,
          })
          return
        }
        process.stdout.write(`Stopped watching ${result.removed.target} (was owned by ${result.removed.owner})\n`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (opts.json) {
          await writeJsonStdout({ ok: false, error: message })
        } else {
          process.stderr.write(`tribe watch remove: ${message}\n`)
        }
        process.exitCode = 1
      }
    })
}
