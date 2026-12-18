/**
 * Tests for `tribe install` / `tribe uninstall` / `tribe doctor`.
 *
 * Plans and apply operations use fixture paths. CLI help tests run the real
 * entry point with an isolated HOME and check configuration bytes directly.
 *
 * @failure Install help executes configuration writes instead of showing usage.
 * @level l4 — actual install CLI process and temporary configuration files.
 * @consumer Users inspecting installation before changing their configuration.
 * @testonly none
 * @reach fs-walk <fixture-only: snapshot the temporary CLI configuration tree>
 *
 * The canonical hook-paths in fixtures look like:
 *   `/bun /tmp/tribe/packages/daemon/src/daemon.ts hook <event>`
 */

import { describe, test, expect, beforeEach, afterEach } from "vitest"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import {
  TRIBE_HOOK_MARKER,
  TRIBE_HOOK_EVENTS,
  planInstall,
  applyInstall,
  planUninstall,
  doctorReport,
  formatInstallPlan,
  formatUninstallPlan,
  type InstallEnv,
} from "../../../packages/daemon/src/lib/install.ts"
import { readTribeConfig } from "../../../packages/daemon/src/lib/autostart-config.ts"

function makeEnv(dir: string, overrides: Partial<InstallEnv> = {}): InstallEnv {
  return {
    claudeSettingsPath: resolve(dir, "claude/settings.json"),
    tribeCliPath: resolve(dir, "tribe/packages/daemon/src/daemon.ts"),
    bunPath: "/usr/local/bin/bun",
    cwd: resolve(dir, "project"),
    recallServerPath: resolve(dir, "tribe/plugins/claude/recall/server.ts"),
    mcpName: "tribe",
    autostartConfigPath: resolve(dir, "claude/tribe/config.json"),
    ...overrides,
  }
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(resolve(path, ".."), { recursive: true })
  writeFileSync(path, JSON.stringify(data, null, 2), "utf-8")
}

function setupFixture(): string {
  const root = mkdtempSync(resolve(tmpdir(), "tribe-install-test-"))
  mkdirSync(resolve(root, "tribe/packages/daemon/src"), { recursive: true })
  mkdirSync(resolve(root, "tribe/plugins/claude/recall"), { recursive: true })
  mkdirSync(resolve(root, "project"), { recursive: true })
  // Create the tribe-cli.ts and server.ts files so existence checks pass.
  writeFileSync(resolve(root, "tribe/packages/daemon/src/daemon.ts"), "// stub")
  writeFileSync(resolve(root, "tribe/plugins/claude/recall/server.ts"), "// stub")
  return root
}

describe("install CLI", () => {
  let root: string
  let home: string

  beforeEach(() => {
    root = mkdtempSync(resolve(tmpdir(), "tribe-install-cli-"))
    home = resolve(root, "home")
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  function runCli(verb: "install" | "uninstall", ...args: string[]) {
    return spawnSync(
      process.execPath,
      [resolve(import.meta.dirname, "../../../packages/daemon/src/daemon.ts"), verb, ...args],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: home,
          // Runtime cache files are not installer configuration; keep the full-tree check meaningful on cold CI.
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          XDG_CONFIG_HOME: resolve(root, "config"),
          XDG_DATA_HOME: resolve(root, "data"),
          XDG_STATE_HOME: resolve(root, "state"),
          XDG_RUNTIME_DIR: resolve(root, "run"),
          TRIBE_SOCKET: resolve(root, "absent.sock"),
          TRIBE_NO_AUTOSTART: "1",
          TRIBE_NO_DAEMON: "1",
          INJECTION_DEBUG_LOG: resolve(root, "injection-debug.jsonl"),
          TRIBE_RECALL_ENGINE_DIR: undefined,
          DEBUG: undefined,
          DEBUG_LOG: undefined,
        },
        encoding: "utf8",
        timeout: 15_000,
      },
    )
  }

  function configuration() {
    return readdirSync(root, { recursive: true, encoding: "utf8" })
      .sort()
      .map((path) => {
        const absolute = resolve(root, path)
        return [path, statSync(absolute).isDirectory() ? null : readFileSync(absolute).toString("base64")]
      })
  }

  // Plan/apply tests bypass argv dispatch; help must never reach those writes.
  test.each([
    ["--help", false],
    ["-h", false],
    ["--help", true],
    ["-h", true],
  ])("%s preserves all configuration (existing: %s)", (flag, existing) => {
    if (existing) {
      writeJson(resolve(home, ".claude/settings.json"), {
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "/user/hook" }] }] },
        permissions: { allow: ["Bash"] },
      })
      writeJson(resolve(home, ".claude/tribe/config.json"), { autostart: "never" })
      writeJson(resolve(root, ".mcp.json"), { mcpServers: { user: { command: "/user/mcp" } } })
    }
    const before = configuration()
    const result = runCli("install", flag)
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(configuration()).toEqual(before)
    expect(result.stdout).toMatch(/\busage\b/i)
  })

  // Same dispatch fault one verb over: `uninstall --help` plans and applies a
  // real uninstall today, so a caller asking what the command does loses hooks.
  test.each([
    ["--help", false],
    ["-h", false],
    ["--help", true],
    ["-h", true],
  ])("uninstall %s preserves all configuration (existing: %s)", (flag, existing) => {
    if (existing) {
      const seeded = runCli("install")
      expect(seeded.status, seeded.stderr).toBe(0)
      // AC1 also covers existing MCP state, which optional install setup may not create.
      writeJson(resolve(root, ".mcp.json"), {
        mcpServers: { tribe: { command: "/fixture/tribe" }, user: { command: "/user/mcp" } },
      })
    }
    const before = configuration()
    const result = runCli("uninstall", flag)
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(configuration(), "help must not remove or rewrite a single file").toEqual(before)
    expect(result.stdout).toMatch(/\busage\b/i)
  })

  // AC2: planUninstall unit tests bypass dispatch/apply; this is the real removal control.
  test("plain uninstall removes Tribe entries and preserves unrelated configuration", () => {
    const installed = runCli("install")
    expect(installed.status, installed.stderr).toBe(0)
    const settingsPath = resolve(home, ".claude/settings.json")
    const mcpPath = resolve(root, ".mcp.json")
    const autostartPath = resolve(home, ".claude/tribe/config.json")
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>>
      permissions?: { allow: string[] }
    }
    const userHook = { hooks: [{ type: "command", command: "/user/hook" }] }
    settings.hooks.SessionStart!.push(userHook)
    settings.permissions = { allow: ["Bash"] }
    writeJson(settingsPath, settings)
    // An existing managed registration is valid uninstall input even when install skips optional MCP setup.
    const userMcp = { command: "/user/mcp" }
    const mcp = { mcpServers: { tribe: { command: "/fixture/tribe" }, user: userMcp }, other: "preserved" }
    writeJson(mcpPath, mcp)
    const autostart = readFileSync(autostartPath, "utf8")

    const result = runCli("uninstall")
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      ...settings,
      hooks: { SessionStart: [userHook] },
    })
    expect(JSON.parse(readFileSync(mcpPath, "utf8"))).toEqual({ ...mcp, mcpServers: { user: userMcp } })
    expect(readFileSync(autostartPath, "utf8")).toBe(autostart)
  })

  test("plain install still writes hooks and autostart configuration", () => {
    const result = runCli("install")
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    const settings = JSON.parse(readFileSync(resolve(home, ".claude/settings.json"), "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
    }
    for (const { claudeName, tribeArg } of TRIBE_HOOK_EVENTS) {
      expect(settings.hooks[claudeName]![0]!.hooks[0]!.command).toContain(`hook ${tribeArg}`)
    }
    expect(readTribeConfig(resolve(home, ".claude/tribe/config.json")).autostart).toBe("daemon")
  })
})

describe("planInstall", () => {
  let root: string
  let env: InstallEnv

  beforeEach(() => {
    root = setupFixture()
    env = makeEnv(root)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test("adds every installed hook when settings.json doesn't exist", () => {
    const plan = planInstall(env)
    expect(plan.settingsExists).toBe(false)
    expect(plan.hooks).toHaveLength(TRIBE_HOOK_EVENTS.length)
    for (const h of plan.hooks) {
      expect(h.action).toBe("add")
      expect(h.command).toContain(TRIBE_HOOK_MARKER)
    }
    // Check the merged settings
    const hooks = plan.nextSettings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>
    for (const { claudeName, tribeArg } of TRIBE_HOOK_EVENTS) {
      expect(hooks[claudeName]).toBeDefined()
      expect(hooks[claudeName]![0]!.hooks[0]!.command).toContain(`hook ${tribeArg}`)
    }
  })

  test("is a no-op when already installed with same paths", () => {
    // Seed settings.json with the canonical install
    writeJson(env.claudeSettingsPath, {
      hooks: Object.fromEntries(
        TRIBE_HOOK_EVENTS.map(({ claudeName, tribeArg }) => [
          claudeName,
          [
            {
              matcher: "",
              hooks: [{ type: "command", command: `${env.bunPath} ${env.tribeCliPath} hook ${tribeArg}` }],
            },
          ],
        ]),
      ),
    })
    const plan = planInstall(env)
    for (const h of plan.hooks) {
      expect(h.action).toBe("unchanged")
    }
  })

  test("updates in place when tribe hook path has changed", () => {
    const oldCli = resolve(root, "other/tribe-cli.ts")
    writeJson(env.claudeSettingsPath, {
      hooks: Object.fromEntries(
        TRIBE_HOOK_EVENTS.map(({ claudeName, tribeArg }) => [
          claudeName,
          [
            {
              matcher: "",
              hooks: [{ type: "command", command: `/old/bun ${oldCli} hook ${tribeArg}` }],
            },
          ],
        ]),
      ),
    })
    const plan = planInstall(env)
    for (const h of plan.hooks) {
      expect(h.action).toBe("update")
      expect(h.previousCommand).toContain(oldCli)
      expect(h.command).toContain(env.tribeCliPath)
    }
    // No duplicate entries were added
    const hooks = plan.nextSettings.hooks as Record<string, unknown[]>
    for (const { claudeName } of TRIBE_HOOK_EVENTS) {
      expect(hooks[claudeName]).toHaveLength(1)
    }
  })

  test("preserves unrelated hook entries", () => {
    writeJson(env.claudeSettingsPath, {
      hooks: {
        SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "/usr/local/bin/user-script.sh" }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/user/dcg" }] }],
      },
      permissions: { allow: ["Bash"] },
    })
    const plan = planInstall(env)
    const hooks = plan.nextSettings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>
    // SessionStart should have both the user script AND the tribe hook.
    expect(hooks.SessionStart).toHaveLength(2)
    expect(hooks.SessionStart![0]!.hooks[0]!.command).toBe("/usr/local/bin/user-script.sh")
    expect(hooks.SessionStart![1]!.hooks[0]!.command).toContain("hook session-start")
    // PreToolUse (not a tribe event) is untouched.
    expect(hooks.PreToolUse).toHaveLength(1)
    expect(hooks.PreToolUse![0]!.hooks[0]!.command).toBe("/user/dcg")
    // Other top-level keys preserved.
    expect(plan.nextSettings.permissions).toEqual({ allow: ["Bash"] })
  })

  test("refuses malformed settings.json instead of planning an overwrite", () => {
    mkdirSync(resolve(env.claudeSettingsPath, ".."), { recursive: true })
    writeFileSync(env.claudeSettingsPath, "{ not json", "utf-8")

    expect(() => planInstall(env)).toThrow(/Invalid JSON in .*settings\.json/)
  })

  test("skips .mcp.json when absent", () => {
    const plan = planInstall(env)
    expect(plan.mcp.action).toBe("skip")
    expect(plan.nextMcp).toBeNull()
  })

  test("refuses malformed .mcp.json instead of planning an overwrite", () => {
    writeJson(env.claudeSettingsPath, { hooks: {} })
    writeFileSync(resolve(env.cwd, ".mcp.json"), "{ not json", "utf-8")

    expect(() => planInstall(env)).toThrow(/Invalid JSON in .*\.mcp\.json/)
  })

  test("adds mcpServers.tribe when .mcp.json exists without it", () => {
    writeJson(resolve(env.cwd, ".mcp.json"), { mcpServers: { tty: { command: "bun", args: ["foo.ts"] } } })
    const plan = planInstall(env)
    expect(plan.mcp.action).toBe("add")
    const servers = plan.nextMcp!.mcpServers as Record<string, unknown>
    expect(servers.tty).toBeDefined()
    // cwd and server are siblings here (project/ vs tribe/) → relative starts
    // with .., so absolute path is emitted.
    expect(servers.tribe).toEqual({ command: "bun", args: [env.recallServerPath] })
  })

  test("emits project-relative path when server lives under cwd (km-style submodule)", () => {
    // Simulate the km layout: the project root contains vendor/tribe/…
    const kmEnv = makeEnv(root, {
      cwd: root,
      recallServerPath: resolve(root, "tribe/plugins/claude/recall/server.ts"),
    })
    writeJson(resolve(kmEnv.cwd, ".mcp.json"), { mcpServers: {} })
    const plan = planInstall(kmEnv)
    expect(plan.mcp.action).toBe("add")
    const servers = plan.nextMcp!.mcpServers as Record<string, unknown>
    expect(servers.tribe).toEqual({ command: "bun", args: ["tribe/plugins/claude/recall/server.ts"] })
  })

  test("plans autostart: daemon when no config file exists", () => {
    const plan = planInstall(env, { autostart: "daemon" })
    expect(plan.autostart.action).toBe("add")
    expect(plan.autostart.requested).toBe("daemon")
    expect(plan.autostart.current).toBeNull()
    const formatted = formatInstallPlan(plan, true)
    expect(formatted).toMatch(/\[ add\] autostart: daemon/)
  })

  test("plans autostart: unchanged when existing config matches requested daemon", () => {
    writeJson(env.autostartConfigPath, { autostart: "daemon" })
    const plan = planInstall(env, { autostart: "daemon" })
    expect(plan.autostart.action).toBe("unchanged")
    expect(plan.autostart.current).toBe("daemon")
    const formatted = formatInstallPlan(plan, true)
    expect(formatted).toMatch(/\[  ok\] autostart: daemon/)
  })

  test("plans autostart: update when existing library and requested daemon", () => {
    writeJson(env.autostartConfigPath, { autostart: "library" })
    const plan = planInstall(env, { autostart: "daemon" })
    expect(plan.autostart.action).toBe("update")
    expect(plan.autostart.current).toBe("library")
    expect(plan.autostart.requested).toBe("daemon")
    const formatted = formatInstallPlan(plan, true)
    expect(formatted).toMatch(/\[ upd\] autostart: library → daemon/)
  })

  test("defaults to daemon when opts.autostart is omitted", () => {
    const plan = planInstall(env)
    expect(plan.autostart.requested).toBe("daemon")
  })

  test("applyInstall writes the autostart config file", () => {
    const plan = planInstall(env, { autostart: "library" })
    applyInstall(plan)
    expect(existsSync(env.autostartConfigPath)).toBe(true)
    const content = JSON.parse(readFileSync(env.autostartConfigPath, "utf-8")) as { autostart: string }
    expect(content.autostart).toBe("library")
  })

  test("applyInstall does not rewrite the config when unchanged", () => {
    writeJson(env.autostartConfigPath, { autostart: "never" })
    const beforeMtime = readFileSync(env.autostartConfigPath, "utf-8")
    const plan = planInstall(env, { autostart: "never" })
    expect(plan.autostart.action).toBe("unchanged")
    applyInstall(plan)
    // File content identical — writeTribeConfig wasn't called
    expect(readFileSync(env.autostartConfigPath, "utf-8")).toBe(beforeMtime)
  })

  test("readTribeConfig returns default { autostart: 'daemon' } when file missing", () => {
    const cfg = readTribeConfig(env.autostartConfigPath)
    expect(cfg.autostart).toBe("daemon")
  })

  test("readTribeConfig returns default for malformed file", () => {
    writeJson(env.autostartConfigPath, { autostart: "bogus-mode" })
    expect(readTribeConfig(env.autostartConfigPath).autostart).toBe("daemon")
  })

  test("readTribeConfig returns default for non-JSON file", () => {
    mkdirSync(resolve(env.autostartConfigPath, ".."), { recursive: true })
    writeFileSync(env.autostartConfigPath, "not json {", "utf-8")
    expect(readTribeConfig(env.autostartConfigPath).autostart).toBe("daemon")
  })
})

describe("planUninstall", () => {
  let root: string
  let env: InstallEnv

  beforeEach(() => {
    root = setupFixture()
    env = makeEnv(root)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test("removes tribe hooks, leaves user hooks alone", () => {
    writeJson(env.claudeSettingsPath, {
      hooks: {
        SessionStart: [
          { matcher: "", hooks: [{ type: "command", command: "/usr/local/bin/user-script.sh" }] },
          {
            matcher: "",
            hooks: [{ type: "command", command: `${env.bunPath} ${env.tribeCliPath} hook session-start` }],
          },
        ],
        UserPromptSubmit: [
          {
            matcher: "",
            hooks: [{ type: "command", command: `${env.bunPath} ${env.tribeCliPath} hook prompt` }],
          },
        ],
      },
    })
    const plan = planUninstall(env)
    const hooks = plan.nextSettings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>
    // User hook still there, tribe hook gone
    expect(hooks.SessionStart).toHaveLength(1)
    expect(hooks.SessionStart![0]!.hooks[0]!.command).toBe("/usr/local/bin/user-script.sh")
    // UserPromptSubmit entirely removed (only had tribe entries)
    expect(hooks.UserPromptSubmit).toBeUndefined()

    // Plan actions
    const ss = plan.hooks.find((h) => h.event === "SessionStart")
    expect(ss?.action).toBe("remove")
    const se = plan.hooks.find((h) => h.event === "SessionEnd")
    expect(se?.action).toBe("none")
  })

  test("removes mcpServers.tribe and legacy mcpServers.lore if it points at tribe/lore server", () => {
    writeJson(resolve(env.cwd, ".mcp.json"), {
      mcpServers: {
        tribe: { command: "bun", args: [env.recallServerPath] },
        lore: { command: "bun", args: ["vendor/tribe/plugins/claude/recall/server.ts"] },
        other: { command: "bun", args: ["unrelated.ts"] },
      },
    })
    const plan = planUninstall(env)
    expect(plan.mcp.action).toBe("remove")
    const servers = plan.nextMcp!.mcpServers as Record<string, unknown>
    expect(servers.tribe).toBeUndefined()
    expect(servers.lore).toBeUndefined()
    expect(servers.other).toBeDefined()
  })

  test("leaves unrelated `lore` entries alone", () => {
    writeJson(resolve(env.cwd, ".mcp.json"), {
      mcpServers: { lore: { command: "bun", args: ["some-other-lore.ts"] } },
    })
    const plan = planUninstall(env)
    const servers = plan.nextMcp!.mcpServers as Record<string, unknown>
    // Shouldn't touch a `lore` server that doesn't point at tribe/lore/server.ts
    expect(servers.lore).toBeDefined()
  })
})

describe("doctorReport", () => {
  let root: string
  let env: InstallEnv

  beforeEach(() => {
    root = setupFixture()
    env = makeEnv(root)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test("reports FAIL when settings.json missing", async () => {
    const report = await doctorReport(env)
    const s = report.checks.find((c) => c.name === "claude-settings")
    expect(s?.level).toBe("fail")
    expect(report.hasFailures).toBe(true)
  })

  test("reports PASS for all hooks when installed correctly", async () => {
    writeJson(env.claudeSettingsPath, {
      hooks: Object.fromEntries(
        TRIBE_HOOK_EVENTS.map(({ claudeName, tribeArg }) => [
          claudeName,
          [
            {
              matcher: "",
              hooks: [{ type: "command", command: `${env.bunPath} ${env.tribeCliPath} hook ${tribeArg}` }],
            },
          ],
        ]),
      ),
    })
    writeJson(resolve(env.cwd, ".mcp.json"), {
      mcpServers: { tribe: { command: "bun", args: [env.recallServerPath] } },
    })
    const report = await doctorReport(env)
    for (const { claudeName } of TRIBE_HOOK_EVENTS) {
      const c = report.checks.find((x) => x.name === `hook-${claudeName}`)
      expect(c?.level).toBe("pass")
    }
    const mcp = report.checks.find((c) => c.name.startsWith("mcp-"))
    expect(mcp?.level).toBe("pass")
  })

  test("reports FAIL when hook points at a missing file", async () => {
    const missing = resolve(root, "deleted/tribe-cli.ts")
    writeJson(env.claudeSettingsPath, {
      hooks: {
        SessionStart: [
          {
            matcher: "",
            hooks: [{ type: "command", command: `/bun ${missing} hook session-start` }],
          },
        ],
      },
    })
    const report = await doctorReport(env)
    const c = report.checks.find((c) => c.name === "hook-SessionStart")
    expect(c?.level).toBe("fail")
    expect(c?.message).toContain(missing)
    expect(report.hasFailures).toBe(true)
  })

  test("reports WARN when .mcp.json is missing", async () => {
    writeJson(env.claudeSettingsPath, {
      hooks: Object.fromEntries(
        TRIBE_HOOK_EVENTS.map(({ claudeName, tribeArg }) => [
          claudeName,
          [
            {
              matcher: "",
              hooks: [{ type: "command", command: `${env.bunPath} ${env.tribeCliPath} hook ${tribeArg}` }],
            },
          ],
        ]),
      ),
    })
    const report = await doctorReport(env)
    const mcp = report.checks.find((c) => c.name === "mcp-json")
    expect(mcp?.level).toBe("warn")
  })

  test("doctorReport names the default config path without repeating daemon liveness", async () => {
    writeJson(env.claudeSettingsPath, { hooks: {} })
    const report = await doctorReport(env)
    expect(report.checks.some((check) => check.name === "daemon")).toBe(false)
    expect(report.checks.find((check) => check.name === "autostart")).toMatchObject({
      level: "pass",
      message: `daemon (default; config=${env.autostartConfigPath})`,
    })
  })

  test("doctorReport names invalid autostart config instead of reporting a healthy default", async () => {
    writeJson(env.autostartConfigPath, { autostart: "not-a-mode" })
    await expect(doctorReport(env)).rejects.toThrow(env.autostartConfigPath)
    writeFileSync(env.autostartConfigPath, "{broken json")
    await expect(doctorReport(env)).rejects.toThrow(env.autostartConfigPath)
  })

  test("formatInstallPlan and formatUninstallPlan are string-producing", () => {
    expect(formatInstallPlan(planInstall(env), true)).toContain("tribe install")
    expect(formatUninstallPlan(planUninstall(env), true)).toContain("tribe uninstall")
  })

  test("doctorReport reports declared autostart unchanged by a file at the socket path", async () => {
    writeJson(env.autostartConfigPath, { autostart: "daemon" })
    writeJson(env.claudeSettingsPath, { hooks: {} })
    const sock = resolve(root, "test-tribe.sock")
    const prevSocket = process.env.TRIBE_SOCKET
    try {
      process.env.TRIBE_SOCKET = sock
      // Socket not created yet
      let report = await doctorReport(env)
      let autostartCheck = report.checks.find((c) => c.name === "autostart")
      expect(autostartCheck?.message).toBe(`daemon (config=${env.autostartConfigPath})`)
      expect(autostartCheck?.message).not.toContain("lore")

      // Socket exists
      writeFileSync(sock, "")
      report = await doctorReport(env)
      autostartCheck = report.checks.find((c) => c.name === "autostart")
      expect(autostartCheck?.message).toBe(`daemon (config=${env.autostartConfigPath})`)
      expect(autostartCheck?.message).not.toContain("lore")
    } finally {
      if (prevSocket !== undefined) {
        process.env.TRIBE_SOCKET = prevSocket
      } else {
        delete process.env.TRIBE_SOCKET
      }
    }
  })
})
