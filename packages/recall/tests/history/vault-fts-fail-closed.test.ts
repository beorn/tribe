/**
 * Fail-closed guards for the vault FTS adapter (recall → km2 vault read path).
 *
 * @failure Recall vault reads can mutate database content or reach km startup through unparsed module edges.
 * @level l2
 * @consumer tribe-recall vault history adapter
 * @reach fs-walk vendor/tribe/packages/daemon/src/** vendor/tribe/packages/recall/src/**
 *
 * The recall/injection pipeline merges matches from the km2 dataset index
 * (`index.db`) strictly through `@ds/core`'s read-only `ItemIndex` API
 * (`openIndex({ path, follow: false })`). These guards pin that this integration
 * can NEVER autostart km, never mutates vault data or sidecar topology, and
 * keeps the import fence clean.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from "vitest"
import ts from "typescript"
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, dirname, extname, relative } from "node:path"
import { fileURLToPath } from "node:url"
import type { ItemIndex } from "@ds/core"
import { makeKmVault, openLiveTestVault, type VaultNode } from "../helpers/km-vault.ts"

// A fresh module graph per test starts with an unbound vault and no open
// handle — what the removed resetVaultDbCacheForTests gave. Rebinding these
// names in beforeEach keeps every call site unchanged.
let bindVaultDb: (typeof import("../../src/history/vault-fts.ts"))["bindVaultDb"]
let getVaultIndex: (typeof import("../../src/history/vault-fts.ts"))["getVaultIndex"]
let getVaultDbPath: (typeof import("../../src/history/vault-fts.ts"))["getVaultDbPath"]
let searchVault: (typeof import("../../src/history/vault-fts.ts"))["searchVault"]

const HERE = dirname(fileURLToPath(import.meta.url))
// packages/recall/tests/history -> repo root
const REPO_ROOT = resolve(HERE, "../../../..")
const VAULT_FTS_SRC = resolve(HERE, "../../src/history/vault-fts.ts")

const BASE_NODES: VaultNode[] = [
  {
    id: "@km/tribe/12345-termless",
    fsPath: "hub/@km/tribe/12345-termless.md",
    title: "Termless headless terminal harness",
    content: "Termless drives a headless pty for silvery rendering tests.",
  },
  {
    id: "@km/docs/architecture",
    fsPath: "docs/architecture.md",
    title: "Architecture",
    content: "The recall pipeline merges vault matches into its result list.",
  },
]

async function makeKmVaultDb(dbPath: string, extra: VaultNode[] = []): Promise<void> {
  await makeKmVault(dbPath, [...BASE_NODES, ...extra], true)
}

async function makeWalKmVaultDb(dbPath: string): Promise<ItemIndex> {
  return openLiveTestVault(dbPath, BASE_NODES)
}

function snapshotVaultFiles(dir: string): Record<string, { size: number; mtimeMs: number; sha256: string }> {
  return Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => {
        const path = join(dir, name)
        const stat = statSync(path)
        const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex")
        return [name, { size: stat.size, mtimeMs: stat.mtimeMs, sha256 }]
      }),
  )
}

function listTsSources(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listTsSources(full))
    } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
      out.push(full)
    }
  }
  return out
}

function sourceFile(src: string, fileName = "module.ts"): ts.SourceFile {
  return ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

// Parse static imports/exports, bare imports, dynamic import(), and legacy
// require() without matching comments or string contents.
function importSpecifiers(src: string, fileName = "module.ts"): string[] {
  const specs: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specs.push(node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]!) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      specs.push(node.arguments[0]!.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile(src, fileName))
  return specs
}

function isBannedSpecifier(spec: string): boolean {
  const normalized = spec.replaceAll("\\", "/")
  return (
    normalized.includes("daemon-client") ||
    normalized.includes("server-routing") ||
    normalized === "@km" ||
    normalized.startsWith("@km/") ||
    /(^|\/)km\/packages\//.test(normalized)
  )
}

function isSpawnSpecifier(spec: string): boolean {
  return spec === "child_process" || spec === "node:child_process" || spec === "execa" || spec === "zx"
}

function spawnPrimitives(src: string, fileName: string): string[] {
  const found = new Set<string>()
  const dottedName = (node: ts.Expression): string | null => {
    if (ts.isIdentifier(node)) return node.text
    if (ts.isPropertyAccessExpression(node)) {
      const owner = dottedName(node.expression)
      return owner ? `${owner}.${node.name.text}` : null
    }
    return null
  }
  const recordExpression = (node: ts.Expression): void => {
    const name = dottedName(node)
    if (name === "Bun.spawn" || name === "Bun.spawnSync" || name === "Bun.$" || name === "Deno.Command") {
      found.add(name)
    }
    if (name === "ensureServer") found.add(name)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) recordExpression(node.expression)
    if (ts.isTaggedTemplateExpression(node)) recordExpression(node.tag)
    // isStringLiteralLike also matches a no-substitution template literal, so a
    // Bun shell tag `$`km daemon`` is caught even though its tag is unenumerated.
    if (ts.isStringLiteralLike(node) && node.text.includes("km daemon")) found.add("km daemon")
    ts.forEachChild(node, visit)
  }
  visit(sourceFile(src, fileName))
  return [...found]
}

// Specifier literals that deny by default anywhere in reachable module content —
// as an import/require()/import() target OR as a string argument (e.g. handed to
// process.getBuiltinModule(...), which the call-shape enumeration above cannot
// see). Substring match on "child_process" also covers the "node:child_process"
// builtin id. This is deny-by-default on the literal, not on the call shape, so
// indirection through getBuiltinModule / a computed require cannot hide it.
const BANNED_CONTENT_LITERALS = ["child_process"]

function bannedContentLiterals(src: string, fileName: string): string[] {
  const found = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) {
      for (const banned of BANNED_CONTENT_LITERALS) {
        if (node.text.includes(banned)) found.add(node.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile(src, fileName))
  return [...found]
}

// `$` imported from Bun's `bun` module is the shell-exec tag; `$`km daemon``
// runs a subprocess. Detect the binding regardless of a rename (`$ as sh`),
// since reachable code holding the tag can spawn under any local name.
function importsBunShell(src: string, fileName: string): boolean {
  let found = false
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "bun" &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const element of node.importClause.namedBindings.elements) {
        // propertyName is the imported name on a rename (`$ as sh`); otherwise
        // the local name IS the imported name.
        const imported = element.propertyName?.text ?? element.name.text
        if (imported === "$") found = true
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile(src, fileName))
  return found
}

function resolveRelativeModule(importer: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null
  const raw = resolve(dirname(importer), spec)
  const extension = extname(raw)
  const withoutJsExtension = /\.[cm]?jsx?$/.test(extension) ? raw.slice(0, -extension.length) : raw
  const candidates = extension
    ? [
        raw,
        `${withoutJsExtension}.ts`,
        `${withoutJsExtension}.tsx`,
        `${withoutJsExtension}.mts`,
        `${withoutJsExtension}.cts`,
      ]
    : [raw, `${raw}.ts`, `${raw}.tsx`, `${raw}.mts`, `${raw}.cts`, join(raw, "index.ts"), join(raw, "index.tsx")]
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null
}

function displayPath(path: string, repoRoot: string): string {
  const rel = relative(repoRoot, path)
  return rel.startsWith("..") ? path : rel
}

function auditSourceImports(file: string, repoRoot: string, rejectSpawnImports = false): string[] {
  const src = readFileSync(file, "utf8")
  const shown = displayPath(file, repoRoot)
  const violations: string[] = []
  for (const spec of importSpecifiers(src, file)) {
    if (isBannedSpecifier(spec) || (rejectSpawnImports && isSpawnSpecifier(spec))) {
      violations.push(`${shown} imports "${spec}"`)
    }
    if (spec.startsWith(".")) {
      const resolved = resolveRelativeModule(file, spec)
      if (resolved && relative(repoRoot, resolved).startsWith("..")) {
        violations.push(`${shown} imports outside repo "${spec}"`)
      }
    }
  }
  return violations
}

function auditModuleGraph(entryPath: string, repoRoot: string): string[] {
  const violations: string[] = []
  const visited = new Set<string>()
  const visit = (file: string): void => {
    if (visited.has(file)) return
    visited.add(file)
    const src = readFileSync(file, "utf8")
    const shown = displayPath(file, repoRoot)
    violations.push(...auditSourceImports(file, repoRoot, true))
    for (const primitive of spawnPrimitives(src, file)) {
      violations.push(`${shown} uses "${primitive}"`)
    }
    for (const literal of bannedContentLiterals(src, file)) {
      violations.push(`${shown} references "${literal}"`)
    }
    if (importsBunShell(src, file)) {
      violations.push(`${shown} imports Bun shell $ from "bun"`)
    }
    for (const spec of importSpecifiers(src, file)) {
      const resolved = resolveRelativeModule(file, spec)
      if (resolved && !relative(repoRoot, resolved).startsWith("..")) visit(resolved)
    }
  }
  visit(entryPath)
  return violations
}

describe("vault-fts fail-closed guards", () => {
  beforeEach(async () => {
    vi.resetModules()
    ;({ bindVaultDb, getVaultIndex, getVaultDbPath, searchVault } = await import("../../src/history/vault-fts.ts"))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  test("READONLY PIN: opens read-only (follow: false), refuses rebuild, still returns hits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-ro-"))
    const dbPath = join(dir, "index.db")
    try {
      await makeKmVaultDb(dbPath)

      bindVaultDb(dbPath)

      // Search over the read-only handle still returns real hits.
      const hits = (await searchVault("termless", 5, getVaultDbPath())).matches
      expect(hits.length).toBeGreaterThan(0)
      expect(hits[0]!.name).toBe("12345-termless")
      expect(hits[0]!.fsPath).toBe("hub/@km/tribe/12345-termless.md")

      const idx = await getVaultIndex()
      expect(idx).not.toBeNull()
      expect(getVaultDbPath()).toBe(dbPath)

      // The read-only ItemIndex refuses rebuild/writes.
      await expect(idx!.rebuild("not allowed")).rejects.toThrow(/read-only|follow: false/u)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("REBUILD SWAP: detects atomic rename-over inode replacement without restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-swap-"))
    const dbPath = join(dir, "index.db")
    const freshPath = join(dir, "index.db.rebuild")
    try {
      await makeKmVaultDb(dbPath)
      bindVaultDb(dbPath)

      // Initial cached handle serves original content and does not contain the rebuilt-only term.
      expect((await searchVault("termless", 5, getVaultDbPath())).matches.length).toBeGreaterThan(0)
      expect((await searchVault("postrebuildneedle", 5, getVaultDbPath())).matches).toHaveLength(0)

      // Simulate km2-vault's atomic index.db.rebuild -> index.db rename swap (ds-core item-index.ts swap()).
      const oldIno = statSync(dbPath).ino
      await makeKmVaultDb(freshPath, [
        {
          id: "hub/@km/tribe/99999-rebuilt.md",
          fsPath: "hub/@km/tribe/99999-rebuilt.md",
          title: "Rebuilt vault document",
          content: "postrebuildneedle only exists after atomic swap",
        },
      ])
      const ckpt = new Database(freshPath)
      ckpt.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      ckpt.close()
      for (const suffix of ["-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true })
      renameSync(freshPath, dbPath)
      for (const suffix of ["-wal", "-shm"]) rmSync(`${freshPath}${suffix}`, { force: true })
      expect(statSync(dbPath).ino).not.toBe(oldIno)

      const swappedHits = (await searchVault("postrebuildneedle", 5, getVaultDbPath())).matches
      expect(swappedHits).toHaveLength(1)
      expect(swappedHits[0]?.fsPath).toBe("hub/@km/tribe/99999-rebuilt.md")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Regression for @i/20-search-and-memory/23189: nested heading matches project to their file source
  // and deduplicate sibling hits from the same document.
  test("projects heading matches to their file source and dedupes sibling hits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-body-"))
    const dbPath = join(dir, "index.db")
    try {
      await makeKmVaultDb(dbPath, [
        {
          id: "hub/@km/tribe/12345-termless.md#row0",
          fsPath: "hub/@km/tribe/12345-termless.md",
          after: "hub/@km/tribe/12345-termless.md",
          title: "",
          content: "vaultneedle appears only in this nested body row",
        },
        {
          id: "hub/@km/tribe/12345-termless.md#row1",
          fsPath: "hub/@km/tribe/12345-termless.md",
          after: "hub/@km/tribe/12345-termless.md#row0",
          title: "",
          content: "a sibling repeats vaultneedle in the same source file",
        },
      ])

      bindVaultDb(dbPath)

      const hits = (await searchVault("vaultneedle", 5, getVaultDbPath())).matches
      expect(hits).toHaveLength(1)
      expect(hits[0]?.id).toMatch(/^hub\/@km\/tribe\/12345-termless\.md#row[01]$/)
      expect(hits[0]?.fsPath).toBe("hub/@km/tribe/12345-termless.md")
      expect(hits[0]?.title).toBe("Termless headless terminal harness")
      expect(hits[0]?.snippet).toContain("vaultneedle")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("FAIL LOUD: an explicitly configured vault with an invalid schema refuses naming the binding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-invalid-"))
    const dbPath = join(dir, "index.db")
    try {
      const db = new Database(dbPath)
      db.run("CREATE TABLE unrelated (id TEXT)")
      db.close()

      bindVaultDb(dbPath)

      await expect(searchVault("termless", 5, getVaultDbPath())).rejects.toThrowError(
        /bound by --vault-db\).*drop the binding/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("FAIL LOUD: a --vault-db file that is missing refuses and does not fall through to discovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-missing-"))
    const dbPath = join(dir, "index.db")
    try {
      expect(() => bindVaultDb(dbPath)).toThrowError(/--vault-db .*index\.db does not exist/)

      // A file bound while present and gone by the first read refuses too, naming the binding.
      await makeKmVaultDb(dbPath)
      bindVaultDb(dbPath)
      rmSync(dbPath)
      await expect(getVaultIndex()).rejects.toThrowError(/bound by --vault-db\).*does not exist.*drop the binding/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("READONLY PIN: live WAL data and sidecar topology are unchanged after recall reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-wal-"))
    const dbPath = join(dir, "index.db")
    let writer: ItemIndex | null = null
    try {
      writer = await makeWalKmVaultDb(dbPath)
      const before = snapshotVaultFiles(dir)
      expect(Object.keys(before)).toEqual(expect.arrayContaining(["index.db", "index.db-wal"]))

      bindVaultDb(dbPath)
      expect((await searchVault("termless", 5, getVaultDbPath())).matches).toHaveLength(1)

      const after = snapshotVaultFiles(dir)
      expect(Object.keys(after)).toEqual(Object.keys(before))
      expect(after["index.db"]).toEqual(before["index.db"])
      expect(after["index.db-wal"]).toEqual(before["index.db-wal"])
    } finally {
      await writer?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("TYPED DEGRADE: no vault db → null handle + empty typed result, no throw", async () => {
    const isolated = mkdtempSync(join(tmpdir(), "tribe-vault-guard-nowalk-"))
    const deep = join(isolated, "a", "b", "c")
    mkdirSync(deep, { recursive: true })
    vi.spyOn(process, "cwd").mockReturnValue(deep)
    try {
      expect(await getVaultIndex()).toBeNull()
      expect(getVaultDbPath()).toBeNull()

      const result = await searchVault("termless", 5, getVaultDbPath())
      expect(result).toEqual({ form: "any", terms: ["termless"], unmatched: [], matched: 0, matches: [] })
    } finally {
      rmSync(isolated, { recursive: true, force: true })
    }
  })

  test("an @ref, a path and a kebab-case name stay one word, without the dots and slashes at a word's edge", async () => {
    const { terms } = await searchVault(
      "Look at @dev/7, docs/a.md. Then silvery-list!\n(Jev) ./tools/run.sh v1.2.3...",
      5,
      null,
    )
    expect(terms).toEqual(["Look", "@dev/7", "docs/a.md", "silvery-list", "Jev", "tools/run.sh", "v1.2.3"])
  })

  test("NO DISCOVERY: a vault database up the cwd is never opened when nothing is bound (25149)", async () => {
    const vaultRoot = mkdtempSync(join(tmpdir(), "tribe-vault-guard-nodiscovery-"))
    mkdirSync(join(vaultRoot, ".km2"))
    await makeKmVaultDb(join(vaultRoot, ".km2", "index.db"))
    const deep = join(vaultRoot, "a", "b")
    mkdirSync(deep, { recursive: true })
    vi.spyOn(process, "cwd").mockReturnValue(deep)
    try {
      expect(getVaultDbPath()).toBeNull()
      expect((await searchVault("termless", 5, getVaultDbPath())).matches).toEqual([])
    } finally {
      rmSync(vaultRoot, { recursive: true, force: true })
    }
  })

  test("BINDING: --vault-db binds the vault, and an empty one refuses (25149)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-bind-"))
    const dbPath = join(dir, "index.db")
    try {
      await makeKmVaultDb(dbPath)

      bindVaultDb(dbPath)
      expect(getVaultDbPath()).toBe(dbPath)
      expect((await searchVault("termless", 5, getVaultDbPath())).matches).toHaveLength(1)
      expect(() => bindVaultDb("")).toThrowError(/--vault-db is empty/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("TYPED DEGRADE: the reachable vault-history graph cannot start km", () => {
    expect(auditModuleGraph(VAULT_FTS_SRC, REPO_ROOT)).toEqual([])
  })

  test("IMPORT-EDGE PIN: scanner recognizes dynamic imports", () => {
    expect(importSpecifiers('async function load() { return import("@km/commands") }')).toContain("@km/commands")
  })

  test("IMPORT-EDGE PIN: reachable helpers cannot hide process startup", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-graph-"))
    try {
      const entryPath = join(dir, "entry.ts")
      writeFileSync(entryPath, 'import { start } from "./helper.ts"\nexport const run = start\n')
      writeFileSync(join(dir, "helper.ts"), 'export const start = () => Bun.spawn(["km", "daemon"])\n')
      expect(auditModuleGraph(entryPath, dir)).toContain('helper.ts uses "Bun.spawn"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Reviewer BLOCK (@agent/9, msg f89ebcea): the scanner returned [] for two
  // vectors that reach km startup through no import/call the enumeration knew.
  test('IMPORT-EDGE PIN: reachable helper cannot start km via Bun $ shell (import { $ } from "bun")', () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-bunsh-"))
    try {
      const entryPath = join(dir, "entry.ts")
      writeFileSync(entryPath, 'import { start } from "./helper.ts"\nexport const run = start\n')
      writeFileSync(join(dir, "helper.ts"), 'import { $ } from "bun"\nexport const start = () => $`km daemon`\n')
      expect(auditModuleGraph(entryPath, dir)).toContain('helper.ts imports Bun shell $ from "bun"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("IMPORT-EDGE PIN: reachable helper cannot start km via renamed Bun $ shell (import { $ as sh })", () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-bunsh-rename-"))
    try {
      const entryPath = join(dir, "entry.ts")
      writeFileSync(entryPath, 'import { start } from "./helper.ts"\nexport const run = start\n')
      writeFileSync(join(dir, "helper.ts"), 'import { $ as sh } from "bun"\nexport const start = () => sh`km daemon`\n')
      expect(auditModuleGraph(entryPath, dir)).toContain('helper.ts imports Bun shell $ from "bun"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('IMPORT-EDGE PIN: reachable helper cannot start km via process.getBuiltinModule("node:child_process")', () => {
    const dir = mkdtempSync(join(tmpdir(), "tribe-vault-guard-getbuiltin-"))
    try {
      const entryPath = join(dir, "entry.ts")
      writeFileSync(entryPath, 'import { start } from "./helper.ts"\nexport const run = start\n')
      writeFileSync(
        join(dir, "helper.ts"),
        'export const start = () => process.getBuiltinModule("node:child_process").spawn("km", ["daemon"])\n',
      )
      expect(auditModuleGraph(entryPath, dir)).toContain('helper.ts references "node:child_process"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("IMPORT-EDGE PIN: no daemon/recall source imports km-cli server plumbing or @km/* runtime", () => {
    const roots = [resolve(REPO_ROOT, "packages/daemon/src"), resolve(REPO_ROOT, "packages/recall/src")]
    const offenders: string[] = []
    for (const root of roots) {
      for (const file of listTsSources(root)) {
        offenders.push(...auditSourceImports(file, REPO_ROOT))
      }
    }
    expect(offenders).toEqual([])
  })
})
