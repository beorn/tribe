/**
 * Fail a standalone vendor/tribe Vitest run handed an excluded or uncollected named test file.
 *
 * THE DEFECT THIS EXISTS FOR (@hh/tooling/44941, per @cto 59970183, matching @hh/tooling/24114):
 * `vendor/tribe/vitest.config.ts` excludes `**\/*.slow.*` and `**\/*.hightea.*`. When a caller passes
 * a `.hightea.test.ts` (or `.slow.test.ts`) file beside a collected fast test file to
 * `vitest run --root vendor/tribe --config vitest.config.ts <files...>`, Vitest silently drops the
 * excluded file and exits 0.
 *
 * Installing this reporter via `configureVitest` mirrors root `named-file-coverage-plugin.ts`: it
 * runs after CLI `--reporter` flags so it cannot be stripped, and throws with the dropped file path
 * and the `--project vendor` / `--project slow` command that actually collects it.
 */
import { existsSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"

export const TRIBE_NAMED_FILE_COVERAGE_REPORTER_ID = "tribe:named-file-coverage"

export type TribeNamedFileCoverageVitest = {
  readonly filenamePattern?: readonly string[]
  readonly config: {
    readonly dir?: string
    readonly root: string
    readonly related?: readonly string[]
    readonly changed?: boolean | string
    readonly shard?: unknown
  }
}

export type TribeNamedFileCoverageContext = {
  readonly vitest: { readonly config: { reporters: unknown[] } }
}

function realpathOrSelf(path: string): string {
  return existsSync(path) ? realpathSync(path) : path
}

/** Resolve a CLI filter to an existing regular file (dropping an optional `:<line>` suffix), or undefined. */
function namedFile(filter: string, cwd: string, dir: string): string | undefined {
  const location = /^(.*):\d+$/u.exec(filter)?.[1]
  for (const base of [dir, cwd]) {
    for (const candidate of location === undefined ? [filter] : [filter, location]) {
      const path = resolve(base, candidate)
      if (existsSync(path) && statSync(path).isFile()) return realpathSync(path)
    }
  }
  return undefined
}

function filterMatchesPath(filter: string, filePath: string, cwd: string, dir: string): boolean {
  const location = /^(.*):\d+$/u.exec(filter)?.[1]
  const clean = (location ?? filter).replaceAll("\\", "/")
  if (clean === "") return true
  const normPath = filePath.replaceAll("\\", "/")
  const normLower = normPath.toLowerCase()
  if (isAbsolute(clean)) return normPath.startsWith(clean) || normLower.startsWith(clean.toLowerCase())
  for (const base of [dir, cwd]) {
    const resolved = resolve(base, clean).replaceAll("\\", "/")
    if (normPath === resolved || normLower === resolved.toLowerCase()) return true
  }
  const relPath = relative(dir, normPath).replaceAll("\\", "/").toLowerCase()
  const cleanLower = clean.replace(/^\.\//u, "").toLowerCase()
  return normLower.includes(cleanLower) || relPath.includes(cleanLower)
}

function describeExclusion(relPath: string): string {
  if (/\.hightea\./u.test(relPath)) {
    return (
      `excluded by **/*.hightea.* in vendor/tribe/vitest.config.ts; ` +
      `run from the hh dev repo root with --project vendor: @in -- bun vitest run --project vendor vendor/tribe/${relPath}`
    )
  }
  if (/\.slow\./u.test(relPath)) {
    return (
      `excluded by **/*.slow.* in vendor/tribe/vitest.config.ts; ` +
      `run from the hh dev repo root with --project slow: @in -- bun vitest run --project slow vendor/tribe/${relPath}`
    )
  }
  return "not collected by vendor/tribe/vitest.config.ts (check include/exclude)"
}

export function uncollectedTribeNamedFiles(input: {
  readonly filters: readonly string[]
  readonly cwd: string
  readonly dir: string
  readonly collected: ReadonlySet<string>
}): string[] {
  const lines: string[] = []
  const seen = new Set<string>()
  const collectedReal = [...input.collected].map((file) => realpathOrSelf(file))
  const collectedSet = new Set(collectedReal)

  for (const filter of input.filters) {
    if (filter === "") continue
    if (/\s/u.test(filter)) {
      lines.push(`vitest: filter "${filter}" contains whitespace (a space-joined file list or malformed filter string)`)
      continue
    }
    const file = namedFile(filter, input.cwd, input.dir)
    const matched =
      file !== undefined
        ? collectedSet.has(file)
        : collectedReal.some((collected) => filterMatchesPath(filter, collected, input.cwd, input.dir))
    if (matched) continue

    if (file !== undefined) {
      if (seen.has(file)) continue
      seen.add(file)
      const rel = relative(input.dir, file).replaceAll("\\", "/")
      lines.push(
        `vitest: ${rel} was named but excluded/uncollected under vendor/tribe/vitest.config.ts; ${describeExclusion(rel)}`,
      )
    } else {
      lines.push(`vitest: filter "${filter}" matched zero test files under vendor/tribe/vitest.config.ts`)
    }
  }
  return lines
}

export function TribeNamedFileCoverageReporter() {
  let vitest: TribeNamedFileCoverageVitest | undefined
  let judged = false
  return {
    id: TRIBE_NAMED_FILE_COVERAGE_REPORTER_ID,
    onInit(instance: TribeNamedFileCoverageVitest): void {
      vitest = instance
    },
    onTestRunStart(specifications: readonly { readonly moduleId: string }[]): void {
      if (judged || vitest === undefined) return
      judged = true
      const { config } = vitest
      if ((config.related?.length ?? 0) > 0 || config.changed || config.shard) return
      const filters = vitest.filenamePattern ?? []
      if (filters.length === 0) return
      const lines = uncollectedTribeNamedFiles({
        filters,
        cwd: process.cwd(),
        dir: config.dir || config.root,
        collected: new Set(specifications.map((specification) => realpathOrSelf(specification.moduleId))),
      })
      if (lines.length === 0) return
      throw new Error(
        `${lines.join("\n")}\n(@hh/tooling/24114 / @hh/tooling/44941: a named file that does not run fails the run)`,
      )
    },
  }
}

function hasTribeNamedFileCoverageReporter(reporters: readonly unknown[]): boolean {
  return reporters.some(
    (reporter) =>
      typeof reporter === "object" &&
      reporter !== null &&
      (reporter as { id?: unknown }).id === TRIBE_NAMED_FILE_COVERAGE_REPORTER_ID,
  )
}

export function tribeNamedFileCoveragePlugin(): {
  name: string
  configureVitest: (context: TribeNamedFileCoverageContext) => void
} {
  return {
    name: TRIBE_NAMED_FILE_COVERAGE_REPORTER_ID,
    configureVitest(context) {
      const reporters = context.vitest.config.reporters
      if (!hasTribeNamedFileCoverageReporter(reporters)) reporters.push(TribeNamedFileCoverageReporter())
    },
  }
}
