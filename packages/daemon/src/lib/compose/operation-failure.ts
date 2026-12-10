/**
 * #43790 — the dispatcher's `operation.failed` catch-all logged only an
 * exception's TYPE and CODE, never a stack, so a plain `Error` (no code) was
 * indistinguishable from a handler-agnostic crash: 166 register failures a day
 * named no throw site. These helpers let the catch name the code that raised a
 * failure WITHOUT logging the exception's message — a message can carry a
 * peer's request content, and the catch is deliberately selective about that.
 */

/**
 * The stack's frame lines only ("    at fn (file:line:col)"). The first line of
 * a stack is `Name: message`, which can carry caller data, so it is dropped;
 * the remaining `at …` frames name where the failure was raised and nothing
 * the caller sent. Bounded so one failure is one short log field.
 */
export function failureStackFrames(error: unknown, max = 3): string[] {
  if (!(error instanceof Error) || typeof error.stack !== "string") return []
  return error.stack
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
    .slice(0, max)
    .map((line) => line.trim())
}

/**
 * A request whose handler ran after daemon shutdown closed the database. The
 * daemon receives a request, then begins "Shutting down..." (census latched
 * off, sockets ended, scope-deferred `db.close()` runs) while the handler is
 * still in flight; its next statement throws `RangeError: Cannot use a closed
 * database`. That is an expected shutdown race, not a fault: the caller is told
 * to reconnect and it stays out of the WARN/ERROR group.
 */
export function isClosedDatabaseError(error: unknown): boolean {
  return error instanceof RangeError && /closed database/i.test(error.message)
}
