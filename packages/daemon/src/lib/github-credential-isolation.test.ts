/**
 * @failure When GITHUB_TOKEN is unset, Wire's githubPlugin fell back to
 *   `execSync("gh auth token")` and health-monitor-plugin spawned
 *   `gh api rate_limit` every ~50s — silently authenticating as the operator's
 *   personal `gh` CLI login instead of using an explicitly declared scoped
 *   token (#33176).
 * @level l2 — clean synthetic env, real trap `gh` executable on PATH, and a
 *   local loopback HTTP fake server (no live env, no network, no real tokens).
 * @consumer githubPlugin, loadPlugins, and healthMonitorPlugin GitHub rate-limit sampler.
 * @testonly none
 */

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getGitHubToken, githubPlugin, MISSING_GITHUB_TOKEN_STATUS } from "./github-plugin.ts"
import { checkGitHubRateLimit, sampleGitHubRateLimit } from "./health-monitor-plugin.ts"
import type { EventClassification, TribeClientApi } from "./plugin-api.ts"
import { loadPlugins } from "./plugin-loader.ts"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const tempDirs: string[] = []
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = []
let warnSpy: { mockRestore(): void; mock: { calls: unknown[][] } } | undefined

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

function makeStubApi(): {
  api: TribeClientApi
  broadcasts: Array<{ content: string; type: string; classification?: EventClassification }>
} {
  const broadcasts: Array<{ content: string; type: string; classification?: EventClassification }> = []
  const api: TribeClientApi = {
    send() {},
    broadcast(content, type, _beadId, classification) {
      broadcasts.push({ content, type, classification })
    },
    claimDedup: () => true,
    hasRecentMessage: () => false,
    getActiveSessions: () => [],
    getSessionNames: () => [],
    getUnreadDms: () => ({ count: 0, oldestTs: 0 }),
  }
  return { api, broadcasts }
}

beforeEach(() => {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
})

afterEach(() => {
  warnSpy?.mockRestore()
  warnSpy = undefined
  while (servers.length > 0) {
    servers.pop()?.stop(true)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("Wire GitHub credential isolation (#33176)", () => {
  it("never invokes ambient `gh` in either consumer when GITHUB_TOKEN is unset in a synthetic env", async () => {
    const { binDir, markerPath } = makeTrapGhDir()
    const bunDir = dirname(process.execPath)
    const githubModule = join(THIS_DIR, "github-plugin.ts")
    const healthModule = join(THIS_DIR, "health-monitor-plugin.ts")
    const loaderModule = join(THIS_DIR, "plugin-loader.ts")
    const probeScript = `
      import { getGitHubToken, githubPlugin } from ${JSON.stringify(githubModule)};
      import { sampleGitHubRateLimit } from ${JSON.stringify(healthModule)};
      import { loadPlugins } from ${JSON.stringify(loaderModule)};

      const token = getGitHubToken();
      const loaded = loadPlugins([githubPlugin], {
        send() {},
        broadcast() {},
        claimDedup: () => true,
        hasRecentMessage: () => false,
        getActiveSessions: () => [],
        getSessionNames: () => [],
        getUnreadDms: () => ({ count: 0, oldestTs: 0 }),
      });
      const rateLimitSample = await sampleGitHubRateLimit();
      loaded.stop();
      console.log(JSON.stringify({ token, handle: loaded.active[0], rateLimitSample }));
    `
    const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", probeScript], {
      cwd: binDir,
      env: {
        PATH: `${binDir}:${bunDir}:/usr/bin:/bin`,
        HOME: binDir,
        GH_TOKEN: "ambient-gh-cli-token-must-be-ignored",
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

    const result = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as {
      token: string | null
      handle: { name: string; active: boolean; error?: string; reason?: string }
      rateLimitSample: { kind: string; status?: string }
    }
    expect(result.token).toBeNull()
    expect(result.handle).toEqual({
      name: "github",
      active: false,
      reason: MISSING_GITHUB_TOKEN_STATUS,
    })
    expect(result.handle.error).toBeUndefined()
    expect(result.rateLimitSample).toEqual({
      kind: "missing-token",
      status: MISSING_GITHUB_TOKEN_STATUS,
    })
    expect(MISSING_GITHUB_TOKEN_STATUS).toContain("GITHUB_TOKEN")
    expect(MISSING_GITHUB_TOKEN_STATUS).toContain("services.yaml")
    expect(MISSING_GITHUB_TOKEN_STATUS).toContain("ahpd secret reference")
  })

  it("uses the explicitly declared GITHUB_TOKEN against a local fake server without invoking trap `gh`", async () => {
    const { binDir, markerPath } = makeTrapGhDir()
    const bunDir = dirname(process.execPath)
    const seenAuthHeaders: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/rate_limit") {
          seenAuthHeaders.push(req.headers.get("authorization") ?? "")
          return new Response(
            JSON.stringify({ resources: { core: { remaining: 4200, limit: 5000, reset: 1800000000 } } }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return new Response("not found", { status: 404 })
      },
    })
    servers.push(server)

    const githubModule = join(THIS_DIR, "github-plugin.ts")
    const healthModule = join(THIS_DIR, "health-monitor-plugin.ts")
    const probeScript = `
      import { getGitHubToken, githubPlugin } from ${JSON.stringify(githubModule)};
      import { sampleGitHubRateLimit } from ${JSON.stringify(healthModule)};

      const token = getGitHubToken();
      const available = githubPlugin.available();
      const reason = githubPlugin.unavailableReason?.() ?? null;
      const rateLimitSample = await sampleGitHubRateLimit({ apiBaseUrl: ${JSON.stringify(server.url.origin)} });
      console.log(JSON.stringify({ token, available, reason, rateLimitSample }));
    `
    const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", probeScript], {
      cwd: binDir,
      env: {
        PATH: `${binDir}:${bunDir}:/usr/bin:/bin`,
        HOME: binDir,
        GITHUB_TOKEN: "synthetic-scoped-token-33176",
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
    expect(seenAuthHeaders).toEqual(["Bearer synthetic-scoped-token-33176"])

    const result = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as {
      token: string | null
      available: boolean
      reason: string | null
      rateLimitSample: { kind: string; rateLimit?: { remaining: number; limit: number; resetAt: number } }
    }
    expect(result).toEqual({
      token: "synthetic-scoped-token-33176",
      available: true,
      reason: null,
      rateLimitSample: {
        kind: "ok",
        rateLimit: { remaining: 4200, limit: 5000, resetAt: 1800000000 },
      },
    })
  })

  it("emits actionable missing-token status once in health monitor and transitions cleanly when a declared token is supplied", async () => {
    const { api, broadcasts } = makeStubApi()
    const alertState = { firedAlerts: new Set<string>() }
    const thresholds = { ghRateLimitWarning: 20 }

    const first = await checkGitHubRateLimit(alertState, thresholds, api, { env: {} })
    const second = await checkGitHubRateLimit(alertState, thresholds, api, { env: { GITHUB_TOKEN: "   " } })
    expect(first).toEqual({ kind: "missing-token", status: MISSING_GITHUB_TOKEN_STATUS })
    expect(second).toEqual({ kind: "missing-token", status: MISSING_GITHUB_TOKEN_STATUS })
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]?.type).toBe("health:gh-rate-limit:missing-token")
    expect(broadcasts[0]?.classification).toEqual({
      delivery: "pull",
      topic: "health:gh-rate-limit:missing-token",
    })
    expect(broadcasts[0]?.content).toContain("GITHUB_TOKEN")
    expect(broadcasts[0]?.content).toContain("services.yaml")
    expect(warnSpy).toHaveBeenCalledTimes(1)

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          JSON.stringify({ resources: { core: { remaining: 500, limit: 5000, reset: 1800000600 } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      },
    })
    servers.push(server)

    const low = await checkGitHubRateLimit(alertState, thresholds, api, {
      env: { GITHUB_TOKEN: "synthetic-declared-token" },
      apiBaseUrl: server.url.origin,
      nowMs: 1800000000 * 1000,
    })
    expect(low).toEqual({
      kind: "ok",
      rateLimit: { remaining: 500, limit: 5000, resetAt: 1800000600 },
    })
    expect(alertState.firedAlerts.has("gh-rate-limit:missing-token")).toBe(false)
    expect(alertState.firedAlerts.has("gh-rate-limit:warning")).toBe(true)
    expect(broadcasts).toHaveLength(2)
    expect(broadcasts[1]?.type).toBe("health:gh-rate-limit:warning")
    expect(broadcasts[1]?.content).toContain("500/5000")
    expect(broadcasts[1]?.content).not.toContain("synthetic-declared-token")
  })

  it("reports HTTP errors loudly from /rate_limit instead of swallowing them", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 })
      },
    })
    servers.push(server)

    const res = await sampleGitHubRateLimit({
      env: { GITHUB_TOKEN: "synthetic-bad-token" },
      apiBaseUrl: server.url.origin,
    })
    expect(res.kind).toBe("error")
    if (res.kind === "error") {
      expect(res.message).toContain("HTTP 401")
      expect(res.message).not.toContain("synthetic-bad-token")
    }
  })

  it("ignores blank GITHUB_TOKEN values and leaves loadPlugins error undefined for unavailable githubPlugin", () => {
    expect(getGitHubToken({ GITHUB_TOKEN: "" })).toBeNull()
    expect(getGitHubToken({ GITHUB_TOKEN: "   \t\n " })).toBeNull()
    expect(getGitHubToken({ GITHUB_TOKEN: "  synthetic-trimmed  " })).toBe("synthetic-trimmed")

    const saved = process.env.GITHUB_TOKEN
    try {
      delete process.env.GITHUB_TOKEN
      const { api } = makeStubApi()
      const loaded = loadPlugins([githubPlugin], api)
      loaded.stop()
      expect(loaded.active).toEqual([{ name: "github", active: false, reason: MISSING_GITHUB_TOKEN_STATUS }])
      expect(warnSpy).toHaveBeenCalledTimes(1)
    } finally {
      if (saved === undefined) delete process.env.GITHUB_TOKEN
      else process.env.GITHUB_TOKEN = saved
    }
  })
})
