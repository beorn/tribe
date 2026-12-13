/**
 * @failure @hh/tooling/44941 (per @cto 59970183): passing a `.hightea.test.ts` or `.slow.test.ts` file to
 *          `vitest run --root vendor/tribe --config vitest.config.ts <files...>` silently dropped the excluded
 *          file and exited 0.
 * @level l0
 * @consumer vendor/tribe/vitest.config.ts (tribeNamedFileCoveragePlugin)
 * @testonly none
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  TRIBE_NAMED_FILE_COVERAGE_REPORTER_ID,
  TribeNamedFileCoverageReporter,
  tribeNamedFileCoveragePlugin,
  uncollectedTribeNamedFiles,
} from "../../../tests/setup/named-file-coverage-plugin.ts"

describe("vendor/tribe vitest named-file coverage guard (@hh/tooling/44941)", () => {
  let dir: string
  let fastFile: string
  let highteaFile: string
  let slowFile: string

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "tribe-44941-")))
    const sub = join(dir, "packages/daemon/src/lib/ahp-host")
    mkdirSync(sub, { recursive: true })
    fastFile = join(sub, "chat-read.test.ts")
    highteaFile = join(sub, "tribe-ahp-contract.hightea.test.ts")
    slowFile = join(sub, "daemon.slow.test.ts")
    writeFileSync(fastFile, "")
    writeFileSync(highteaFile, "")
    writeFileSync(slowFile, "")
  })

  afterEach(() => {
    safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
  })

  it("refuses an excluded .hightea.test.ts named beside a collected file and points to --project vendor", () => {
    const lines = uncollectedTribeNamedFiles({
      filters: [
        "packages/daemon/src/lib/ahp-host/chat-read.test.ts",
        "packages/daemon/src/lib/ahp-host/tribe-ahp-contract.hightea.test.ts",
      ],
      cwd: dir,
      dir,
      collected: new Set([fastFile]),
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("packages/daemon/src/lib/ahp-host/tribe-ahp-contract.hightea.test.ts")
    expect(lines[0]).toContain("excluded by **/*.hightea.*")
    expect(lines[0]).toContain(
      "--project vendor vendor/tribe/packages/daemon/src/lib/ahp-host/tribe-ahp-contract.hightea.test.ts",
    )
  })

  it("refuses an excluded .slow.test.ts and points to --project slow", () => {
    const lines = uncollectedTribeNamedFiles({
      filters: ["packages/daemon/src/lib/ahp-host/daemon.slow.test.ts:12"],
      cwd: dir,
      dir,
      collected: new Set([fastFile]),
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("excluded by **/*.slow.*")
    expect(lines[0]).toContain("--project slow vendor/tribe/packages/daemon/src/lib/ahp-host/daemon.slow.test.ts")
  })

  it("accepts collected named files and matching substring filters, and refuses unmatched filters", () => {
    expect(
      uncollectedTribeNamedFiles({
        filters: ["packages/daemon/src/lib/ahp-host/chat-read.test.ts", "chat-read"],
        cwd: dir,
        dir,
        collected: new Set([fastFile]),
      }),
    ).toEqual([])

    const unmatched = uncollectedTribeNamedFiles({
      filters: ["chat-read", "no-such-filter"],
      cwd: dir,
      dir,
      collected: new Set([fastFile]),
    })
    expect(unmatched).toHaveLength(1)
    expect(unmatched[0]).toContain('filter "no-such-filter" matched zero test files')
  })

  it("reporter throws on excluded named files, skips changed/related/shard runs, and plugin installs once", () => {
    const reporter = TribeNamedFileCoverageReporter()
    reporter.onInit({
      filenamePattern: [
        "packages/daemon/src/lib/ahp-host/chat-read.test.ts",
        "packages/daemon/src/lib/ahp-host/tribe-ahp-contract.hightea.test.ts",
      ],
      config: { root: dir },
    })
    expect(() => reporter.onTestRunStart([{ moduleId: fastFile }])).toThrow(/--project vendor/u)

    const skipped = TribeNamedFileCoverageReporter()
    skipped.onInit({
      filenamePattern: ["packages/daemon/src/lib/ahp-host/tribe-ahp-contract.hightea.test.ts"],
      config: { root: dir, changed: true },
    })
    expect(() => skipped.onTestRunStart([{ moduleId: fastFile }])).not.toThrow()

    const reporters: unknown[] = []
    const plugin = tribeNamedFileCoveragePlugin()
    plugin.configureVitest({ vitest: { config: { reporters } } })
    plugin.configureVitest({ vitest: { config: { reporters } } })
    expect(reporters).toHaveLength(1)
    expect((reporters[0] as { id: string }).id).toBe(TRIBE_NAMED_FILE_COVERAGE_REPORTER_ID)
  })
})
