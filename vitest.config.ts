/**
 * Vitest config for the tribe monorepo.
 *
 * Run: `bun run test` (bunx --bun vitest run — the recall engine needs the
 * bun runtime for bun:sqlite).
 */

import { defineConfig } from "vitest/config"
import { tribeNamedFileCoveragePlugin } from "./tests/setup/named-file-coverage-plugin.ts"

export default defineConfig({
  plugins: [tribeNamedFileCoveragePlugin()],
  test: {
    include: ["packages/**/tests/**/*.test.ts", "packages/daemon/src/**/*.test.ts", "plugins/**/tests/**/*.test.ts"],
    // .slow. tests hit real services (sockets, daemons) — opt-in only.
    // .hightea. tests read a Hightea checkout at HIGHTEA_ROOT and fail by name without one (#44360, @cto 32aabd3b).
    // Tribe's own CI has no Hightea checkout, so they stay out of this suite. The hh dev repo's `vendor` project
    // runs them in its queue's check, where the checkout exists.
    exclude: ["**/node_modules/**", "**/dist/**", "**/*.slow.*", "**/*.hightea.*"],
    // tmpdir-redirect keeps fixtures/sockets out of the shared macOS tmpdir,
    // whose degraded readdir wedges spawned bun subprocesses (see file header).
    // isolate-managed-seat keeps a managed seat's declared roster and launch
    // state directory out of every test daemon and plugin (see file header).
    setupFiles: [
      "tests/setup/tmpdir-redirect.ts",
      "tests/setup/isolate-managed-seat.ts",
      "tests/setup/no-live-fleet-answers.ts",
    ],
    // A test that reaches connectOrStart on the guard socket default spawns a
    // DETACHED daemon that outlives the run. This reaps them at the end. It has
    // to be globalSetup: a top-level afterAll in a setupFiles module never runs.
    globalSetup: ["tests/setup/reap-guard-daemons.ts"],
    // Shared fleet host cap: an uncapped standalone run spawns 31 workers (#44009); CLI --maxWorkers still wins.
    maxWorkers: 2,
  },
})
