/**
 * #43299: disposing a query model whose native load or embed was still running crashed Bun's main thread (segfault at
 * 0xAC) while recall waited on synthesis, in 6 of 22 busy-host searches. The cap now leaves a timed-out model to the
 * process exit; a model whose embedding settled is still disposed.
 */
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { startVaultQueryEmbedding, type VaultQueryModel } from "../../src/history/vault-semantic.ts"

describe("the vault query embedding's cap (#43299)", () => {
  let dir: string
  let env: NodeJS.ProcessEnv
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tribe-vault-semantic-cap-"))
    const modelPath = join(dir, "embeddinggemma-300M-Q8_0.gguf")
    writeFileSync(modelPath, "fixture: never loaded")
    env = { RECALL_EMBED_MODEL: modelPath }
  })
  afterEach(() => {
    safeRemoveSync(dir, { within: tmpdir() })
  })

  function fixtureModel(behaviour: { load: () => Promise<void>; embed: () => Promise<Float32Array> }) {
    const calls = { dispose: 0 }
    const model: VaultQueryModel = {
      load: behaviour.load,
      embed: behaviour.embed,
      dispose: async () => {
        calls.dispose++
      },
    }
    return { calls, open: () => model }
  }

  test("a load that outlasts the cap rejects with the cap's cause and never disposes the model", async () => {
    const still = new Promise<never>(() => {})
    const { calls, open } = fixtureModel({ load: () => still, embed: () => still })
    const embedding = startVaultQueryEmbedding("pinned lists", { env, open })

    await expect(embedding.settle(20)).rejects.toThrow("the query embedding took longer than 20 ms")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls.dispose).toBe(0)
  })

  test("an embedding that settles within the cap still disposes the model", async () => {
    const { calls, open } = fixtureModel({ load: async () => {}, embed: async () => new Float32Array(3) })
    const embedding = startVaultQueryEmbedding("pinned lists", { env, open })

    await expect(embedding.settle(1_000)).rejects.toThrow("the contract dimension is")
    expect(calls.dispose).toBe(1)
  })
})
