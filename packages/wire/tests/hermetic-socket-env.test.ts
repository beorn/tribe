/**
 * Pin: the vitest global setup (tests/setup/tmpdir-redirect.ts) points
 * TRIBE_SOCKET at a per-run guard path before any test module loads.
 *
 * Without it, any test-spawned CLI/adapter that resolves a socket with no
 * explicit arg falls through resolveSocketPath()'s env chain to the REAL
 * per-user daemon socket (~/.local/share/tribe/tribe.sock) — the test
 * suite and the live coordination daemon must never share a socket
 * (2026-06-12 daemon-death incident; cause unproven, class closed here).
 *
 * If this pin fires, someone removed the guard from the setup file —
 * restore it there; do NOT scrub the env inside individual tests.
 */

import { homedir } from "node:os"
import { describe, expect, it } from "vitest"
import { ahpHostStateDir } from "../src/lib/ahp-host-secret.ts"
import { resolveSocketPath } from "../src/paths.ts"

describe("hermetic socket env", () => {
  it("TRIBE_SOCKET is the per-run guard path, never the real daemon socket", () => {
    const guard = process.env.TRIBE_SOCKET
    expect(guard).toBeDefined()
    expect(guard).toContain("tribe-guard")
    expect(guard).toMatch(/tribe\.sock$/)
    expect(resolveSocketPath()).toBe(guard)
    expect(resolveSocketPath()).not.toContain(".local/share/tribe")
  })

  // #44360: a test daemon that resolved the runner's real AHP host folder dialed Hightea as that host.
  it("XDG_DATA_HOME is pinned away from the real data folder, so no test resolves the real AHP host folder", () => {
    const real = ahpHostStateDir({ HOME: homedir() })
    expect(process.env.XDG_DATA_HOME?.trim()).toBeTruthy()
    expect(ahpHostStateDir()).not.toBe(real)
    expect(ahpHostStateDir().startsWith(homedir() + "/.local/share")).toBe(false)
  })
})
