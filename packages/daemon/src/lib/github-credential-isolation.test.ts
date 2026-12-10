/**
 * @failure When GITHUB_TOKEN was unset, Wire's githubPlugin fell back to
 *   `execSync("gh auth token")` and health-monitor-plugin spawned
 *   `gh api rate_limit` every ~50s — silently authenticating as the operator's
 *   personal `gh` CLI login instead of using an explicitly declared scoped
 *   token (#33176). #43637 removed the token altogether: the plugin is now the
 *   upstream watchlist alone and reads public repos anonymously, so no
 *   credential of any kind (declared, ambient or `gh`) may reach GitHub.
 * @level l2 — clean synthetic env, real trap `gh` executable on PATH, and a
 *   local loopback HTTP fake server (no live env, no network, no real tokens).
 * @consumer githubPlugin, loadPlugins, ghFetchWithMeta.
 * @testonly none
 */

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { formatRemovedSettingsWarning } from "./github-plugin.ts"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const tempDirs: string[] = []
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = []

function makeTrapGhDir(): { binDir: string; markerPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "tribe-gh-trap-"))
  tempDirs.push(dir)
  const markerPath = join(dir, "gh-invoked.log")
  const ghPath = join(dir, "gh")
  writeFileSync(
    ghPath,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${markerPath}"\necho "personal-operator-token-must-never-be-read"\n`,
    "utf8",
  )
  chmodSync(ghPath, 0o755)
  return { binDir: dir, markerPath }
}

afterEach(() => {
  while (servers.length > 0) {
    servers.pop()?.stop(true)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("Wire GitHub credential isolation (#33176, #43637)", () => {
  it("loads the plugin and reads GitHub with no credential, whatever token the environment holds, never invoking `gh`", async () => {
    const { binDir, markerPath } = makeTrapGhDir()
    const bunDir = dirname(process.execPath)
    const seenAuthHeaders: Array<string | null> = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seenAuthHeaders.push(req.headers.get("authorization"))
        return new Response(JSON.stringify({ number: 1, state: "open" }), {
          status: 200,
          headers: { "content-type": "application/json", "x-ratelimit-remaining": "59", "x-ratelimit-limit": "60" },
        })
      },
    })
    servers.push(server)

    const githubModule = join(THIS_DIR, "github-plugin.ts")
    const loaderModule = join(THIS_DIR, "plugin-loader.ts")
    const probeScript = `
      import { ghFetchWithMeta, githubPlugin } from ${JSON.stringify(githubModule)};
      import { loadPlugins } from ${JSON.stringify(loaderModule)};

      const loaded = loadPlugins([githubPlugin], {
        send() {},
        broadcast() {},
        claimDedup: () => true,
        hasRecentMessage: () => false,
        getActiveSessions: () => [],
        getSessionNames: () => [],
        getUnreadDms: () => ({ count: 0, oldestTs: 0 }),
      });
      const read = await ghFetchWithMeta("/repos/o/r/issues/1", { apiBaseUrl: ${JSON.stringify(server.url.origin)} });
      loaded.stop();
      console.log(JSON.stringify({ handle: loaded.active[0], read }));
    `
    const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", probeScript], {
      cwd: binDir,
      env: {
        PATH: `${binDir}:${bunDir}:/usr/bin:/bin`,
        HOME: binDir,
        GH_TOKEN: "ambient-gh-cli-token-must-be-ignored",
        GITHUB_TOKEN: "declared-token-must-be-ignored-43637",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])

    expect(exitCode, stderr).toBe(0)
    expect(
      existsSync(markerPath),
      `trap gh was invoked: ${existsSync(markerPath) ? readFileSync(markerPath, "utf8") : ""}`,
    ).toBe(false)
    expect(seenAuthHeaders).toEqual([null])

    const result = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as {
      handle: { name: string; active: boolean; error?: string; reason?: string }
      read: { data: unknown; rateLimitRemaining?: number; rateLimitTotal?: number }
    }
    expect(result.handle).toEqual({ name: "github", active: true })
    expect(result.read).toEqual({
      data: { number: 1, state: "open" },
      rateLimitRemaining: 59,
      rateLimitTotal: 60,
    })
    expect(`${stdout}${stderr}`).not.toContain("declared-token-must-be-ignored-43637")
  })

  it("names every removed setting still declared, and stays quiet when none is", () => {
    expect(formatRemovedSettingsWarning({})).toBeNull()
    expect(formatRemovedSettingsWarning({ GITHUB_TOKEN: "   " })).toBeNull()
    const warning = formatRemovedSettingsWarning({
      GITHUB_TOKEN: "synthetic-never-echoed",
      GITHUB_WORKFLOW_INCIDENT_OWNER: "@dev/fixer",
    })
    expect(warning).toBe(
      "github: ignoring GITHUB_TOKEN, GITHUB_WORKFLOW_INCIDENT_OWNER: the parts they configured were removed in #43637; " +
        "drop them from the wire service declaration",
    )
    expect(warning).not.toContain("synthetic-never-echoed")
  })
})
