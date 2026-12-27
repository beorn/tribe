/**
 * Tribe install / uninstall / doctor — Claude Code setup automation.
 *
 * Goal: one command to wire up the hooks in `~/.claude/settings.json` and the
 * autostart mode file, so users don't have to hand-edit JSON.
 *
 * Shape:
 *  - `planInstall(env)` produces an `InstallPlan` — pure, no writes.
 *  - `applyInstall(plan)` performs the writes.
 *  - `planUninstall(env)` / `applyUninstall(plan)` are the inverse.
 *  - `doctorReport(env)` is read-only diagnostics.
 *
 * The split lets us surface `--dry-run` trivially and keeps testing easy:
 * construct an `env` with fixture paths, call `planInstall`, assert on the
 * returned plan without touching the real filesystem.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, resolve } from "node:path"
import { TRIBE_BUN_FLAGS } from "tribe-wire/lib/daemon-environment"
import {
  DEFAULT_AUTOSTART,
  VALID_AUTOSTART_MODES,
  readTribeConfig,
  resolveConfigPath,
  writeTribeConfig,
  type TribeAutostart,
} from "./autostart-config.ts"
import { fileURLToPath } from "node:url"

// ---------------------------------------------------------------------------
// Marker — used to identify tribe-installed hook entries
// ---------------------------------------------------------------------------

/** Stable substring we look for to identify current hook entries in settings.json. */
export const TRIBE_HOOK_MARKER = "daemon.ts hook "

const LEGACY_TRIBE_HOOK_MARKERS = ["tribe-cli.ts hook "] as const

function isTribeHookCommand(command: string, tribeArg: string): boolean {
  const markers = [TRIBE_HOOK_MARKER, ...LEGACY_TRIBE_HOOK_MARKERS]
  return markers.some((marker) => command.includes(marker)) && command.trimEnd().endsWith(` ${tribeArg}`)
}

/** Any spelling of a call to one of our hooks, its options included, alone in its line or not. */
function callsTribeHook(command: string, tribeArg: string): boolean {
  const call = `(?:^|[\\s/"'])(?:tribe[\\w.-]*|daemon\\.ts)["']?\\s+hook\\s+${tribeArg}(?=[\\s"']|$)`
  return new RegExp(call, "u").test(command)
}

/** A line that also runs something else is not only ours. */
function isRetiredHookCommand(command: string, tribeArg: string): boolean {
  return callsTribeHook(command, tribeArg) && !/[;&|\n]/u.test(command)
}

/** Claude Code hook events we install handlers for. */
export const TRIBE_HOOK_EVENTS = [
  { claudeName: "SessionStart", tribeArg: "session-start" },
  { claudeName: "SessionEnd", tribeArg: "session-end" },
  { claudeName: "PreCompact", tribeArg: "pre-compact" },
] as const

/**
 * Hook events we no longer install but still take out, on install and on
 * uninstall, so an existing settings.json sheds them. The per-prompt hook ran
 * the automatic recall search before every message.
 */
export const RETIRED_TRIBE_HOOK_EVENTS = [{ claudeName: "UserPromptSubmit", tribeArg: "prompt" }] as const

// ---------------------------------------------------------------------------
// Environment — everything the install/doctor logic depends on
// ---------------------------------------------------------------------------

export interface InstallEnv {
  /** Path to `~/.claude/settings.json` (overridable for tests). */
  claudeSettingsPath: string
  /** Path to the tribe-cli.ts entry point. Absolute. Used in hook commands. */
  tribeCliPath: string
  /** `bun` executable path. Used to prefix hook commands. */
  bunPath: string
  /** Path to the autostart config file (default `~/.claude/tribe/config.json`). */
  autostartConfigPath: string
}

function bunLauncher(): string {
  const executable = process.execPath.replace(/\/\.bun-wrapped$/, "/bun")
  for (const profile of [".bun", ".nix-profile"]) {
    const launcher = resolve(homedir(), profile, "bin/bun")
    if (existsSync(launcher) && realpathSync(launcher) === executable) return launcher
  }
  return process.execPath
}

export function defaultInstallEnv(overrides: Partial<InstallEnv> = {}): InstallEnv {
  const claudeDir = overrides.claudeSettingsPath ? dirname(overrides.claudeSettingsPath) : resolve(homedir(), ".claude")
  const cliDir = dirname(fileURLToPath(import.meta.url))
  // packages/daemon/src/lib → packages/daemon/src
  const daemonSrcDir = resolve(cliDir, "..")
  return {
    claudeSettingsPath: resolve(claudeDir, "settings.json"),
    tribeCliPath: resolve(daemonSrcDir, "daemon.ts"),
    bunPath: bunLauncher(),
    autostartConfigPath: resolveConfigPath(),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// JSON helpers — safe read, in-memory patch
// ---------------------------------------------------------------------------

function readJsonOrEmpty(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {}
  const raw = readFileSync(path, "utf-8")
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`Invalid JSON in ${path}: ${message}`)
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>
  }
  throw new Error(`Expected JSON object in ${path}`)
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", "utf-8")
}

// ---------------------------------------------------------------------------
// Install — plan
// ---------------------------------------------------------------------------

export interface HookChange {
  event: string
  action: "add" | "update" | "unchanged" | "remove" | "keep"
  command: string
  previousCommand?: string
}

export interface AutostartChange {
  action: "add" | "update" | "unchanged"
  requested: TribeAutostart
  current: TribeAutostart | null
}

export interface InstallPlan {
  env: InstallEnv
  settingsExists: boolean
  hooks: HookChange[]
  /** The merged settings object that applyInstall will write. */
  nextSettings: Record<string, unknown>
  /** Autostart config change. */
  autostart: AutostartChange
}

interface HookEntry {
  type: string
  command: string
}
interface HookMatcher {
  matcher?: string
  hooks: HookEntry[]
}

function buildHookCommand(env: InstallEnv, tribeArg: string): string {
  return `${Bun.$.escape(env.bunPath)} ${TRIBE_BUN_FLAGS.join(" ")} ${env.tribeCliPath} hook ${tribeArg}`
}

function findTribeIndex(matchers: HookMatcher[], tribeArg: string): { mi: number; hi: number } | null {
  for (let mi = 0; mi < matchers.length; mi++) {
    const m = matchers[mi]
    if (!m || !Array.isArray(m.hooks)) continue
    for (let hi = 0; hi < m.hooks.length; hi++) {
      const h = m.hooks[hi]
      if (!h || typeof h.command !== "string") continue
      if (isTribeHookCommand(h.command, tribeArg)) {
        return { mi, hi }
      }
    }
  }
  return null
}

/** Takes every matching line out of one event, and the event with its last line. Answers the first line it took. */
function takeHookOut(
  hooks: Record<string, HookMatcher[]>,
  claudeName: string,
  matches: (command: string) => boolean,
): string | undefined {
  const isOurs = (hook: HookEntry): boolean => typeof hook.command === "string" && matches(hook.command)
  const matchers = hooks[claudeName] ?? []
  const first = matchers.flatMap((matcher) => matcher.hooks).find(isOurs)
  if (first === undefined) return undefined
  const left = matchers
    .map((matcher) => ({ ...matcher, hooks: matcher.hooks.filter((hook) => !isOurs(hook)) }))
    .filter((matcher) => matcher.hooks.length > 0)
  if (left.length === 0) delete hooks[claudeName]
  else hooks[claudeName] = left
  return first.command
}

export function planInstall(env: InstallEnv, opts: { autostart?: TribeAutostart } = {}): InstallPlan {
  const requestedAutostart: TribeAutostart = opts.autostart ?? DEFAULT_AUTOSTART
  const settings = readJsonOrEmpty(env.claudeSettingsPath)
  const settingsExists = existsSync(env.claudeSettingsPath)

  // Deep-clone the hooks subtree so the plan's nextSettings is independent
  // of the source-of-truth — callers can dry-run freely.
  const hooksTree = (settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {}) as Record<
    string,
    HookMatcher[]
  >
  const nextHooks: Record<string, HookMatcher[]> = {}
  for (const [k, v] of Object.entries(hooksTree)) {
    nextHooks[k] = Array.isArray(v) ? v.map((m) => ({ ...m, hooks: [...(m.hooks ?? [])] })) : []
  }

  const hookChanges: HookChange[] = []
  for (const { claudeName, tribeArg } of TRIBE_HOOK_EVENTS) {
    const desiredCommand = buildHookCommand(env, tribeArg)
    const matchers = (nextHooks[claudeName] ?? []) as HookMatcher[]
    nextHooks[claudeName] = matchers
    const found = findTribeIndex(matchers, tribeArg)
    if (found) {
      const m = matchers[found.mi]
      const existing = m?.hooks[found.hi]
      if (m && existing) {
        if (existing.command === desiredCommand) {
          hookChanges.push({ event: claudeName, action: "unchanged", command: desiredCommand })
        } else {
          hookChanges.push({
            event: claudeName,
            action: "update",
            command: desiredCommand,
            previousCommand: existing.command,
          })
          m.hooks[found.hi] = { type: "command", command: desiredCommand }
        }
      }
    } else {
      hookChanges.push({ event: claudeName, action: "add", command: desiredCommand })
      matchers.push({ matcher: "", hooks: [{ type: "command", command: desiredCommand }] })
    }
  }
  for (const { claudeName, tribeArg } of RETIRED_TRIBE_HOOK_EVENTS) {
    const command = takeHookOut(nextHooks, claudeName, (line) => isRetiredHookCommand(line, tribeArg))
    if (command !== undefined) hookChanges.push({ event: claudeName, action: "remove", command })
    for (const hook of (nextHooks[claudeName] ?? []).flatMap((matcher) => matcher.hooks)) {
      if (typeof hook.command !== "string" || !callsTribeHook(hook.command, tribeArg)) continue
      hookChanges.push({ event: claudeName, action: "keep", command: hook.command })
    }
  }

  const nextSettings: Record<string, unknown> = { ...settings, hooks: nextHooks }

  // Autostart config change
  const configFileExists = existsSync(env.autostartConfigPath)
  const currentAutostart: TribeAutostart | null = configFileExists
    ? readTribeConfig(env.autostartConfigPath).autostart
    : null
  let autostartChange: AutostartChange
  if (currentAutostart === null) {
    autostartChange = { action: "add", requested: requestedAutostart, current: null }
  } else if (currentAutostart === requestedAutostart) {
    autostartChange = { action: "unchanged", requested: requestedAutostart, current: currentAutostart }
  } else {
    autostartChange = { action: "update", requested: requestedAutostart, current: currentAutostart }
  }

  return {
    env,
    settingsExists,
    hooks: hookChanges,
    nextSettings,
    autostart: autostartChange,
  }
}

export function applyInstall(plan: InstallPlan): void {
  writeJson(plan.env.claudeSettingsPath, plan.nextSettings)
  if (plan.autostart.action !== "unchanged") {
    writeTribeConfig(plan.env.autostartConfigPath, { autostart: plan.autostart.requested })
  }
}

export function formatInstallPlan(plan: InstallPlan, dryRun: boolean): string {
  const lines: string[] = []
  lines.push(`${dryRun ? "[dry-run] " : ""}tribe install`)
  lines.push(`  settings: ${plan.env.claudeSettingsPath}${plan.settingsExists ? "" : " (will create)"}`)
  for (const h of plan.hooks) {
    const tag = { unchanged: "  ok", add: " add", update: " upd", remove: " rm ", keep: "keep" }[h.action]
    lines.push(`    [${tag}] ${h.event}: ${h.command}`)
    if (h.action === "update" && h.previousCommand) {
      lines.push(`          was: ${h.previousCommand}`)
    }
    if (h.action === "keep") {
      lines.push("          left as it is. This Tribe hook is retired: please take its call out of the line by hand")
    }
  }
  lines.push(`  autostart: ${plan.env.autostartConfigPath}`)
  const a = plan.autostart
  if (a.action === "unchanged") {
    lines.push(`    [  ok] autostart: ${a.requested}`)
  } else if (a.action === "add") {
    lines.push(`    [ add] autostart: ${a.requested}`)
  } else {
    lines.push(`    [ upd] autostart: ${a.current} → ${a.requested}`)
  }
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Uninstall
// ---------------------------------------------------------------------------

export interface UninstallPlan {
  env: InstallEnv
  hooks: Array<{ event: string; action: "remove" | "none"; command?: string }>
  nextSettings: Record<string, unknown>
}

export function planUninstall(env: InstallEnv): UninstallPlan {
  const settings = readJsonOrEmpty(env.claudeSettingsPath)
  const hooksTree = (settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {}) as Record<
    string,
    HookMatcher[]
  >
  const nextHooks: Record<string, HookMatcher[]> = {}
  for (const [k, v] of Object.entries(hooksTree)) {
    nextHooks[k] = Array.isArray(v) ? v.map((m) => ({ ...m, hooks: [...(m.hooks ?? [])] })) : []
  }
  const hookChanges: UninstallPlan["hooks"] = []
  const takeOut = (claudeName: string, matches: (command: string) => boolean): void => {
    const command = takeHookOut(nextHooks, claudeName, matches)
    hookChanges.push(
      command === undefined ? { event: claudeName, action: "none" } : { event: claudeName, action: "remove", command },
    )
  }
  for (const { claudeName, tribeArg } of TRIBE_HOOK_EVENTS) {
    takeOut(claudeName, (line) => isTribeHookCommand(line, tribeArg))
  }
  for (const { claudeName, tribeArg } of RETIRED_TRIBE_HOOK_EVENTS) {
    takeOut(claudeName, (line) => isRetiredHookCommand(line, tribeArg))
  }

  const nextSettings: Record<string, unknown> = { ...settings, hooks: nextHooks }

  return { env, hooks: hookChanges, nextSettings }
}

export function applyUninstall(plan: UninstallPlan): void {
  writeJson(plan.env.claudeSettingsPath, plan.nextSettings)
}

export function formatUninstallPlan(plan: UninstallPlan, dryRun: boolean): string {
  const lines: string[] = [`${dryRun ? "[dry-run] " : ""}tribe uninstall`]
  lines.push(`  settings: ${plan.env.claudeSettingsPath}`)
  for (const h of plan.hooks) {
    const tag = h.action === "remove" ? " rm " : "  ok"
    lines.push(`    [${tag}] ${h.event}${h.command ? `: ${h.command}` : ""}`)
  }
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Doctor — read-only diagnostics
// ---------------------------------------------------------------------------

export type DoctorLevel = "pass" | "warn" | "fail"

export interface DoctorCheck {
  name: string
  level: DoctorLevel
  message: string
  hint?: string
}

export interface DoctorReport {
  env: InstallEnv
  checks: DoctorCheck[]
  /** True if any check is "fail". */
  hasFailures: boolean
}

// oxlint-disable-next-line typescript/require-await -- Preserve the existing Promise/error contract after removing socket I/O.
export async function doctorReport(env: InstallEnv): Promise<DoctorReport> {
  const checks: DoctorCheck[] = []

  // 1. Claude settings.json
  if (!existsSync(env.claudeSettingsPath)) {
    checks.push({
      name: "claude-settings",
      level: "fail",
      message: `missing: ${env.claudeSettingsPath}`,
      hint: "run `tribe install` to create it",
    })
  } else {
    const settings = readJsonOrEmpty(env.claudeSettingsPath)
    const hooksTree = (settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {}) as Record<
      string,
      HookMatcher[]
    >
    for (const { claudeName, tribeArg } of TRIBE_HOOK_EVENTS) {
      const matchers = hooksTree[claudeName] ?? []
      const found = findTribeIndex(matchers, tribeArg)
      if (!found) {
        checks.push({
          name: `hook-${claudeName}`,
          level: "fail",
          message: `no tribe handler installed for ${claudeName}`,
          hint: "run `tribe install`",
        })
      } else {
        const cmd = matchers[found.mi]?.hooks[found.hi]?.command ?? ""
        const parts = cmd.split(/\s+/).filter(Boolean)
        const cliPath = parts.find((p) => p.endsWith("daemon.ts") || p.endsWith("tribe-cli.ts"))
        if (!cliPath) {
          checks.push({
            name: `hook-${claudeName}`,
            level: "warn",
            message: `installed but command looks unusual: ${cmd}`,
          })
        } else if (!existsSync(cliPath)) {
          checks.push({
            name: `hook-${claudeName}`,
            level: "fail",
            message: `hook points at missing file: ${cliPath}`,
            hint: "run `tribe install` to refresh the path",
          })
        } else if (cliPath !== env.tribeCliPath) {
          checks.push({
            name: `hook-${claudeName}`,
            level: "warn",
            message: `hook path ${cliPath} differs from current cli ${env.tribeCliPath}`,
            hint: "run `tribe install` to refresh the path",
          })
        } else {
          checks.push({ name: `hook-${claudeName}`, level: "pass", message: `installed` })
        }
      }
    }
  }

  // Autostart is a declared configuration fact. Wire owns daemon liveness.
  const configExists = existsSync(env.autostartConfigPath)
  let mode: TribeAutostart = DEFAULT_AUTOSTART
  if (configExists) {
    const configured = readJsonOrEmpty(env.autostartConfigPath).autostart
    if (typeof configured !== "string" || !VALID_AUTOSTART_MODES.includes(configured as TribeAutostart)) {
      throw new Error(
        `invalid autostart in ${env.autostartConfigPath}: expected ${VALID_AUTOSTART_MODES.join("|")}, got ${JSON.stringify(configured)}`,
      )
    }
    mode = configured as TribeAutostart
  }
  const source = `${configExists ? "" : "default; "}config=${env.autostartConfigPath}`
  const envOverride = process.env.TRIBE_NO_DAEMON === "1"
  checks.push({
    name: "autostart",
    level: "pass",
    message: envOverride ? `library (TRIBE_NO_DAEMON=1 overrides ${mode}; ${source})` : `${mode} (${source})`,
  })

  const hasFailures = checks.some((c) => c.level === "fail")
  return { env, checks, hasFailures }
}
