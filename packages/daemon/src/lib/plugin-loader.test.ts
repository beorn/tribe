/**
 * @failure #43728: the plugin loader logged an unavailable plugin at INFO and
 *   carried on (Wire's github plugin was off for 6 days unseen), and `tribe
 *   status` had no reason to show because an unavailable plugin without an
 *   `unavailableReason()` recorded none. A log line below WARN never reaches the
 *   central error read that pages an owner (@cto dd6195a8).
 * @level l1 — real loader, synthetic plugins, subprocess for the log pipeline.
 * @consumer loadPlugins (Wire daemon plugin loader).
 * @testonly none
 */

import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const LOADER = join(THIS_DIR, "plugin-loader.ts")

const CLIENT_API_STUB = `{
  send() {},
  broadcast() {},
  claimDedup: () => true,
  hasRecentMessage: () => false,
  getActiveSessions: () => [],
  getSessionNames: () => [],
  getUnreadDms: () => ({ count: 0, oldestTs: 0 }),
}`

async function runProbe(source: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", source], {
    cwd: THIS_DIR,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? THIS_DIR,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { code, stdout, stderr }
}

describe("plugin loader loudness (#43728)", () => {
  it("an unavailable plugin writes one WARN line naming it, its reason and the cure", async () => {
    const { code, stderr } = await runProbe(`
      import { loadPlugins } from ${JSON.stringify(LOADER)};
      const loaded = loadPlugins([{
        name: "ghost-plugin",
        available: () => false,
        unavailableReason: () => "GHOST_TOKEN is unset",
        start() {},
      }], ${CLIENT_API_STUB});
      console.log(JSON.stringify(loaded.active));
    `)
    expect(code).toBe(0)
    const lines = stderr.split("\n").filter((line) => line.includes("ghost-plugin"))
    expect(lines, stderr).toHaveLength(1)
    expect(lines[0]).toMatch(/WARN/)
    expect(lines[0]).toContain("GHOST_TOKEN is unset")
    expect(lines[0]).toMatch(/cure/i)
  })

  it("records a reason for an unavailable plugin that gives none, so status can show why", async () => {
    const { code, stdout } = await runProbe(`
      import { loadPlugins } from ${JSON.stringify(LOADER)};
      const loaded = loadPlugins([{ name: "mute-plugin", available: () => false, start() {} }], ${CLIENT_API_STUB});
      console.log(JSON.stringify(loaded.active));
    `)
    expect(code).toBe(0)
    const active = JSON.parse(stdout.trim().split("\n").pop() ?? "[]") as Array<{
      name: string
      active: boolean
      reason?: string
    }>
    expect(active).toEqual([{ name: "mute-plugin", active: false, reason: expect.any(String) }])
    expect(active[0]?.reason).toBeTruthy()
  })
})
