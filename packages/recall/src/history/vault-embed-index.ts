/**
 * The vault embedding pass of `recall index` (@ag/recall/three-dark-search-paths, D3/D4).
 *
 * Runs only when `--vault-db` is bound. First use or a changed stat/contract hashes the GGUF and checks its pin;
 * an unchanged generation reuses its verified digest (CTO 33868, 3bad8137/a01b54d9).
 * The pass refreshes the published generation when its contract and digest match the running ones. Otherwise it
 * fills a building generation with the running identity, publishing it once a pass covers every document it can.
 * When nothing is published yet, the first generation is published at once, so its partial coverage is served and
 * reported while the backfill runs.
 */
import type { Database } from "bun:sqlite"
import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { createStore } from "@tobilu/qmd/store"
import {
  modelIdentity,
  modelFileStat,
  recallEmbedContract,
  requirePinnedModel,
  requireRecallEmbedModel,
  type ModelIdentity,
} from "./vault-embed-model.ts"
import { createQmdEmbedRuntime, type QmdEmbedRuntime } from "./vault-embed-qmd.ts"
import { refreshVaultEmbeddings, type VaultEmbedRefreshReport } from "./vault-embed-refresh.ts"
import { QMD_SEED_MODEL_URI, seedVaultEmbeddingsFromQmd, type VaultEmbedSeedReport } from "./vault-embed-seed.ts"
import {
  beginVaultEmbedGeneration,
  contractIdentity,
  publishVaultEmbedGeneration,
  readPublishedVaultEmbedGeneration,
  vaultEmbedGenerationMismatch,
  type VaultEmbedContract,
} from "./vault-embed-store.ts"
import { openVaultIndex } from "./vault-fts.ts"

/**
 * Resolve the vault root directory from a bound vault index path:
 * - km2 sub-vault: `<repo>/.git/km2/sub-<name>/index.db` -> `<repo>/<name>`
 * - km2 repo-root: `<root>/.git/km2/index.db` -> `<root>`
 * - standalone: `<root>/.km2/index.db` -> `<root>`
 */
export function vaultRootOf(vaultDbPath: string): string {
  const dir = dirname(vaultDbPath)
  const dirName = basename(dir)
  if (dirName === ".km" || dirName === ".km2") return dirname(dir)
  const parent = dirname(dir)
  if (dirName === "km2" && basename(parent) === ".git") return dirname(parent)
  if (dirName.startsWith("sub-") && basename(parent) === "km2" && basename(dirname(parent)) === ".git") {
    return join(dirname(dirname(parent)), dirName.slice("sub-".length))
  }
  throw new Error(
    `--vault-db ${vaultDbPath} is not a recognized vault index path (<repo>/.git/km2[/sub-<name>]/index.db or <root>/.km2/index.db), so the vault's file paths have no root to resolve against`,
  )
}

export interface VaultEmbedPassReport extends VaultEmbedRefreshReport {
  readonly generation: number
  readonly published: boolean
}

export interface VaultEmbedPassOptions {
  readonly db: Database
  readonly vaultDbPath: string
  readonly timeLeftMs: () => number
  readonly now?: number
  readonly env?: NodeJS.ProcessEnv
  readonly contract?: VaultEmbedContract
  /** Production builds qmd's runtime on RECALL_EMBED_MODEL; a test passes a fixture. */
  readonly runtime?: (contract: VaultEmbedContract) => QmdEmbedRuntime
}

/**
 * The published generation when its identity matches the running one; else a building generation with the running
 * identity, which publishes after a complete pass, or at once when nothing is published yet.
 */
function selectGeneration(
  db: Database,
  contract: VaultEmbedContract,
  model: ModelIdentity,
  now: number,
): { generation: number; publishWhenComplete: boolean } {
  requirePinnedModel(contract, model)
  const contractJson = contractIdentity(contract)
  const ggufSha256 = model.sha256
  // Same digest: a moved or touched model file is the same model, so record where a query now finds it.
  const recordStat = db.prepare("UPDATE vault_embed_generation SET gguf_stat = ? WHERE id = ?")
  const published = readPublishedVaultEmbedGeneration(db)
  if (published && vaultEmbedGenerationMismatch(published, contract, { sha256: ggufSha256 }) === null) {
    recordStat.run(model.stat, published.id)
    return { generation: published.id, publishWhenComplete: false }
  }
  const building = db
    .prepare(
      "SELECT id FROM vault_embed_generation WHERE state = 'building' AND contract_json = ? AND gguf_sha256 = ? ORDER BY id DESC LIMIT 1",
    )
    .get(contractJson, ggufSha256) as { id: number } | null
  if (building) recordStat.run(model.stat, building.id)
  const generation = building?.id ?? beginVaultEmbedGeneration(db, { contract, ggufSha256, ggufStat: model.stat, now })
  if (published) return { generation, publishWhenComplete: true }
  publishVaultEmbedGeneration(db, generation)
  return { generation, publishWhenComplete: false }
}

export interface VaultEmbedSeedRunOptions {
  readonly db: Database
  readonly vaultDbPath: string
  /** qmd's index.sqlite, opened through qmd's own createStore. */
  readonly qmdDbPath: string
  readonly now?: number
  readonly env?: NodeJS.ProcessEnv
  readonly contract?: VaultEmbedContract
  readonly runtime?: (contract: VaultEmbedContract) => QmdEmbedRuntime
  readonly qmdModel?: string
}

/** `recall index --vault-seed-qmd`: the one-time seed into the selected generation (tokenizes; embeds nothing). */
export async function runVaultEmbedSeed(
  options: VaultEmbedSeedRunOptions,
): Promise<VaultEmbedSeedReport & { generation: number }> {
  const env = options.env ?? process.env
  const modelPath = requireRecallEmbedModel(env)
  if (!existsSync(options.qmdDbPath)) {
    throw new Error(`--vault-seed-qmd ${options.qmdDbPath} does not exist, so there is no qmd store to seed from`)
  }
  const vaultId = realpathSync(options.vaultDbPath)
  const contract = options.contract ?? recallEmbedContract()
  const { generation } = selectGeneration(
    options.db,
    contract,
    await modelIdentity(modelPath),
    options.now ?? Date.now(),
  )
  const runtime = (options.runtime ?? ((c) => createQmdEmbedRuntime(c, env)))(contract)
  const qmd = createStore(options.qmdDbPath)
  try {
    const report = await seedVaultEmbeddingsFromQmd({
      db: options.db,
      qmdDb: qmd.db as unknown as Database,
      vaultIndex: await openVaultIndex(vaultId),
      vaultRoot: vaultRootOf(vaultId),
      vaultId,
      generation,
      contract,
      chunker: runtime.chunker,
      qmdModel: options.qmdModel ?? QMD_SEED_MODEL_URI,
    })
    return { ...report, generation }
  } finally {
    qmd.close()
  }
}

export async function runVaultEmbedPass(options: VaultEmbedPassOptions): Promise<VaultEmbedPassReport> {
  const { db } = options
  const env = options.env ?? process.env
  const modelPath = requireRecallEmbedModel(env)
  const vaultId = realpathSync(options.vaultDbPath)
  const vaultRoot = vaultRootOf(vaultId)
  const contract = options.contract ?? recallEmbedContract()
  const now = options.now ?? Date.now()

  const stat = modelFileStat(modelPath)
  const verified = db
    .prepare(
      "SELECT gguf_sha256 AS sha256, gguf_stat AS stat FROM vault_embed_generation WHERE state IN ('published', 'building') AND contract_json = ? AND gguf_stat = ? ORDER BY CASE state WHEN 'published' THEN 0 ELSE 1 END, id DESC LIMIT 1",
    )
    .get(contractIdentity(contract), stat) as ModelIdentity | null
  const model = verified ?? (await modelIdentity(modelPath))
  const { generation, publishWhenComplete } = selectGeneration(db, contract, model, now)

  let runtime: QmdEmbedRuntime | undefined
  const getRuntime = (): QmdEmbedRuntime =>
    (runtime ??= (options.runtime ?? ((c) => createQmdEmbedRuntime(c, env)))(contract))
  const report = await refreshVaultEmbeddings({
    db,
    vaultIndex: await openVaultIndex(vaultId),
    vaultId,
    vaultRoot,
    generation,
    contract,
    chunker: {
      chunk: (...args) => getRuntime().chunker.chunk(...args),
      title: (...args) => getRuntime().chunker.title(...args),
      format: (...args) => getRuntime().chunker.format(...args),
    },
    embedder: { embed: (inputs) => getRuntime().embedder.embed(inputs) },
    timeLeftMs: options.timeLeftMs,
  })
  let isPublished = !publishWhenComplete
  if (publishWhenComplete && !report.stoppedEarly) {
    publishVaultEmbedGeneration(db, generation)
    isPublished = true
  }
  return { ...report, generation, published: isPublished }
}
