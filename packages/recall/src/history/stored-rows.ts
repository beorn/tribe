import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { getCachedStatement } from "./db-queries.ts"
import { hideKeys } from "../lib/keys.ts"

interface Row {
  uuid?: string | null
  type: string
  toolName: string | null
  timestamp: number
  text: string | null
  line?: number | null
}

/** What the index holds of a conversation, ticked off while its transcript is read again: only what's new gets written. */
export interface StoredRows {
  /** Whether the index holds this row already; if not, the caller stores it. */
  holds(row: Row): boolean
  /** Deletes what wasn't ticked off. */
  dropRest(): void
}

/**
 * Call it inside the transaction that writes. `whole`: the transcript holds all there is, so from the first row on that
 * isn't stored in its place the rest goes and is stored anew, because a search takes a row's number for its age.
 * Otherwise a row that the transcript lacks stays, wherever it stands.
 */
export function storedRows(db: Database, sessionId: string, whole: boolean): StoredRows {
  const signature = ({ uuid, type, toolName, timestamp, text, line }: Row): string =>
    createHash("sha256")
      .update([uuid ?? "", type, toolName ?? "", timestamp, whole ? (line ?? "") : "", hideKeys(text ?? "")].join("\0"))
      .digest("base64")
  const rows = db
    .prepare(
      `SELECT id, uuid, type, tool_name AS toolName, content AS text, file_paths AS paths, timestamp, line
       FROM messages WHERE session_id = ? ORDER BY id`,
    )
    .iterate(sessionId) as Iterable<Row & { id: number; paths: string | null }>
  const notSeen = new Map<string, number[]>()
  for (const { id, paths, ...row } of rows) {
    // A masking rule younger than the row reaches it here.
    const text = row.text && hideKeys(row.text)
    const maskedPaths = paths && hideKeys(paths)
    if (text !== row.text || maskedPaths !== paths) {
      getCachedStatement(db, "UPDATE messages SET content = ?, file_paths = ? WHERE id = ?").run(text, maskedPaths, id)
    }
    const key = signature({ ...row, text })
    const ids = notSeen.get(key)
    if (ids) ids.push(id)
    else notSeen.set(key, [id])
  }
  let last = 0
  const dropRest = (): void => {
    const drop = getCachedStatement(db, "DELETE FROM messages WHERE id = ?")
    for (const ids of notSeen.values()) for (const id of ids) drop.run(id)
    notSeen.clear()
  }
  return {
    holds(row) {
      const ids = notSeen.get(signature(row))
      const id = ids?.[0]
      if (id !== undefined && (!whole || id > last)) {
        ids?.shift()
        last = id
        return true
      }
      if (whole) dropRest()
      return false
    },
    dropRest,
  }
}
