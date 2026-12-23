/**
 * The Worker the prompt hook's recall runs in, so a deadline can leave it behind (@ag/tribe/25071 stopgap). Recall is
 * synchronous SQLite, as is the anchor's glossary read. This Worker handles both under the same caller deadline.
 * Loaded only by recall-deadline.ts.
 */
import { setSuppressConsole } from "loggily"
import { IndexWriterBusyError } from "../history/db.ts"
import type { RecallOptions } from "../history/recall-shared.ts"
import { recall } from "../history/search.ts"
import { deriveVaultAnchor } from "../history/vault-glossary.ts"

// Silence console sinks in the worker so recall logging never leaks to stderr (25392).
setSuppressConsole(true)

declare const self: Worker

self.onmessage = async (
  event: MessageEvent<
    { id: number } & ({ query: string; options: RecallOptions } | { prompt: string; vaultDb: string })
  >,
) => {
  const request = event.data
  const { id } = request
  try {
    if ("prompt" in request) {
      postMessage({ id, ok: true, anchor: await deriveVaultAnchor(request.prompt, request.vaultDb) })
    } else {
      postMessage({ id, ok: true, result: await recall(request.query, request.options) })
    }
  } catch (error) {
    postMessage({
      id,
      ok: false,
      busy: error instanceof IndexWriterBusyError,
      message: error instanceof Error ? error.message : String(error),
      // 45149: the class name is what lets the caller rebuild a VaultDbError on its own thread; a plain Error
      // across the Worker boundary would read as an unrelated failure and fail the whole prompt hook.
      errorName: error instanceof Error ? error.name : "Error",
    })
  }
}
// The caller sends its first request only after this line (47934).
postMessage({ listening: true })
