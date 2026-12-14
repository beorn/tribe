/**
 * A bound vault Recall cannot open is a skipped leg, never a failed turn (45149).
 *
 * @failure 519 prompt hooks from 2026-12-11 to 12-14 died on one stale --vault-db: inject-core rethrew the
 *          vault's open error, so the prompt lost its transcript search too.
 */
import { describe, expect, test, vi } from "vitest"

const { createMemorySeenStore, runInjectDelta } = await import("../../src/lib/inject-core.ts")
const { createDeadlineRecall } = await import("../../src/lib/recall-deadline.ts")
const { VaultDbError } = await import("../../src/history/vault-fts.ts")

const SALIENT = "why does src/lib/inject-core.ts stall the prompt hook past thirty seconds tonight?"
const VAULT_FAILS = new URL("../fixtures/recall-vault-fail.worker.ts", import.meta.url)
const VAULT = "/fixture/vault/.km/state.db"

function vaultOpenError(): InstanceType<typeof VaultDbError> {
  return new VaultDbError(
    `Vault index ${VAULT} (bound by --vault-db) could not be opened read-only ` +
      `(openIndex({ follow: false }): schema version (none) is not 9). ` +
      `Verify the vault index path, or drop the binding to disable vault search.`,
  )
}

describe("a vault that cannot be opened never fails the turn", () => {
  test("the anchor leg is skipped, and the prompt search still runs", async () => {
    const recall = vi.fn(async (_query: string, _options: { phases?: readonly string[] }) => ({ results: [] }))

    const result = await runInjectDelta(SALIENT, createMemorySeenStore(), {
      vaultDb: VAULT,
      deps: {
        recall: recall as never,
        ensureProjectSourcesIndexed: () => {},
        deriveVaultAnchor: () => {
          throw vaultOpenError()
        },
      },
    })

    expect(result.skipped).toBe(false)
    if (!result.skipped) expect(result.skippedSteps?.anchor).toContain("could not be opened read-only")
    // Only the prompt call ran: the vault call needs an anchor.
    expect(recall).toHaveBeenCalledTimes(1)
    expect(recall.mock.calls[0]?.[1].phases).not.toContain("vault")
  })

  test("the vault call is skipped, and the prompt search still answers", async () => {
    const failure = vaultOpenError()
    const recall = vi.fn(async (_query: string, options: { phases?: readonly string[] }) => {
      if (options.phases?.includes("vault")) throw failure
      return { results: [] }
    })

    const result = await runInjectDelta(SALIENT, createMemorySeenStore(), {
      vaultDb: VAULT,
      deps: {
        recall: recall as never,
        ensureProjectSourcesIndexed: () => {},
        deriveVaultAnchor: () => ({ query: "inject-core stall", identifier: "inject-core" }),
      },
    })

    expect(result.skipped).toBe(false)
    if (!result.skipped) expect(result.skippedSteps?.recall_vault).toContain("could not be opened read-only")
    // The vault leg and then the prompt leg: the second still ran.
    expect(recall).toHaveBeenCalledTimes(2)
  })

  test("an unrelated vault-call error still propagates", async () => {
    const recall = vi.fn(async (_query: string, options: { phases?: readonly string[] }) => {
      if (options.phases?.includes("vault")) throw new Error("boom")
      return { results: [] }
    })

    await expect(
      runInjectDelta(SALIENT, createMemorySeenStore(), {
        vaultDb: VAULT,
        deps: {
          recall: recall as never,
          ensureProjectSourcesIndexed: () => {},
          deriveVaultAnchor: () => ({ query: "inject-core stall", identifier: "inject-core" }),
        },
      }),
    ).rejects.toThrow("boom")
  })
})

// @failure The 45149 skip keyed on VaultDbError, but the hook runs recall in the deadline Worker and the error
// crossed that boundary as a plain Error, so a bad binding still exited 1 and the prompt lost its transcript
// search. Proven through a real Worker, not an injected dep.
describe("the vault error survives the deadline worker", () => {
  test("a vault failure through the real Worker is a skipped leg, and the prompt search still answers", async () => {
    const recall = createDeadlineRecall({ deadlineMs: 10_000, workerUrl: VAULT_FAILS })
    try {
      const result = await runInjectDelta(SALIENT, createMemorySeenStore(), {
        vaultDb: VAULT,
        deps: {
          recall,
          ensureProjectSourcesIndexed: () => {},
          deriveVaultAnchor: () => ({ query: "inject-core stall", identifier: "inject-core" }),
        },
      })
      expect(result.skipped).toBe(false)
      if (!result.skipped) expect(result.skippedSteps?.recall_vault).toContain("could not be opened read-only")
    } finally {
      recall.close()
    }
  }, 15_000)

  test("an unclassified worker failure still propagates", async () => {
    const recall = createDeadlineRecall({ deadlineMs: 10_000, workerUrl: VAULT_FAILS })
    try {
      await expect(
        runInjectDelta(SALIENT, createMemorySeenStore(), {
          vaultDb: VAULT,
          deps: {
            recall,
            ensureProjectSourcesIndexed: () => {},
            deriveVaultAnchor: () => ({ query: "plain", identifier: "plain" }),
          },
        }),
      ).rejects.toThrow("recall failed in its worker: boom")
    } finally {
      recall.close()
    }
  }, 15_000)
})
