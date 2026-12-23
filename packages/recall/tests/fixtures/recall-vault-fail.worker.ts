/**
 * A recall Worker that fails the way a bound vault fails: the vault phase posts the error's class name, which is how
 * recall-deadline.ts rebuilds a VaultDbError on the caller's thread instead of a plain Error (45149). Every other
 * query answers empty, so the prompt leg can still run; a query of "plain" posts an unclassified failure, so a test
 * can prove unrelated worker errors still propagate.
 */
declare const self: Worker

const VAULT_LINE =
  "Vault index /fixture/vault/.km/state.db (bound by --vault-db) could not be opened read-only " +
  "(openIndex({ follow: false }): schema version (none) is not 9). " +
  "Verify the vault index path, or drop the binding to disable vault search."

self.onmessage = (event: MessageEvent<{ id: number; query: string; options?: { phases?: readonly string[] } }>) => {
  const { id, query, options } = event.data
  if (query === "plain") {
    self.postMessage({ id, ok: false, busy: false, message: "boom" })
    return
  }
  if (options?.phases?.includes("vault")) {
    self.postMessage({ id, ok: false, busy: false, message: VAULT_LINE, errorName: "VaultDbError" })
    return
  }
  self.postMessage({ id, ok: true, result: { results: [] } })
}
self.postMessage({ listening: true })

export {}
