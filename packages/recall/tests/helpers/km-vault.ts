/**
 * A km2 dataset index fixture for recall tests: builds a real `@ds/core` SQLite `index.db` via
 * `createMemoryStore` + `openIndex` (no raw `nodes`/`nodes_fts` SQL).
 */
import {
  asActor,
  asItemId,
  asOperationId,
  createMemoryStore,
  openIndex,
  type Cursor,
  type Facts,
  type ItemIndex,
  type StoredItem,
  type Write,
} from "@ds/core"
import { dirname, join } from "node:path"

export interface VaultNode {
  id: string
  fsPath: string
  title: string
  content: string
  /** Optional parent document id when this node is a heading inside another file. */
  after?: string
  status?: string
}

const enc = new TextEncoder()
const dec = new TextDecoder()

const testFacts = {
  name: "recall-test-vault",
  version: "1",
  document(items: readonly StoredItem[]): Facts[] {
    return items.map((item) => {
      const lines = dec.decode(item.bytes).split("\n")
      const first = lines[0] ?? ""
      const title = first.startsWith("# ") ? first.slice(2) : ""
      const rest = first.startsWith("# ") ? lines.slice(1) : lines
      const fields: Record<string, { kind: "text"; text: string }[]> = {}
      const body: string[] = []
      for (const line of rest) {
        const m = /^(status|created|updated|owner|superseded-by)::\s*(.+)$/u.exec(line)
        if (m) (fields[m[1]!] ??= []).push({ kind: "text", text: m[2]! })
        else body.push(line)
      }
      return {
        title,
        kind: item.order === 0 ? "file" : "heading",
        fields,
        tags: [],
        bodyTags: [],
        links: [],
        text: body.join("\n"),
        warnings: [],
      }
    })
  },
}

function bytesOf(node: VaultNode): Uint8Array {
  const lines: string[] = []
  if (node.title) lines.push(`# ${node.title}`)
  if (node.status) lines.push(`status:: ${node.status}`)
  if (node.content) lines.push(node.content)
  return enc.encode(lines.join("\n"))
}

/** Open a live `@ds/core` writer index at `path` seeded with `nodes` (caller closes it). */
export async function openLiveTestVault(path: string, nodes: VaultNode[]): Promise<ItemIndex> {
  let now = 1_000
  let seq = 0
  const store = createMemoryStore({ clock: () => ++now })
  const index = await openIndex({ store, facts: testFacts, path, pollMs: 2 })
  let last: Cursor | null = null
  for (const node of nodes) {
    const id = node.after ? asItemId(node.id) : asItemId(node.fsPath)
    const write: Write = node.after
      ? { kind: "put", id, expect: "absent", bytes: bytesOf(node), place: { after: asItemId(node.after) } }
      : { kind: "put", id, expect: "absent", bytes: bytesOf(node) }
    const res = await store.commit(
      [
        {
          operationId: asOperationId(`seed-${++seq}`),
          actor: asActor("@test/recall"),
          summary: "seed",
          writes: [write],
        },
      ],
      { committer: asActor("@ds/core") },
    )
    if (!res.ok) {
      await index.close()
      throw new Error(`makeKmVault seed refused on ${id}: ${JSON.stringify(res)}`)
    }
    last = res.cursor
  }
  if (last !== null && !(await index.reached(last, 2_000))) {
    await index.close()
    throw new Error(`makeKmVault: writer did not reach ${last} at ${path}`)
  }
  return index
}

/** Write a `@ds/core` vault index holding `nodes` at `path` (or `<dir>/index.db`) and return its path. */
export async function makeKmVault(dirOrPath: string, nodes: VaultNode[], explicitFile = false): Promise<string> {
  const path = explicitFile ? dirOrPath : join(dirOrPath, "index.db")
  const writer = await openLiveTestVault(path, nodes)
  await writer.close()
  // Also ensure parent dir exists (already created by Database)
  void dirname(path)
  return path
}
