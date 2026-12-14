/**
 * 39440 — write a response, then run the mailbox acknowledgements it carries.
 *
 * The daemon used to acknowledge inside the handler, before the response existed on the wire. A one-shot CLI
 * (`tribe inbox --consume`) that hit its 10 s daemon-call deadline has closed — and, with
 * `destroyOnCallTimeout`, destroyed — its socket; a daemon blocked in a SQLite write cannot notice the close
 * until its event loop resumes, so `socket.destroyed` read before the write is not delivery evidence. A write
 * the kernel refused, or a socket already closed, is: the rows then stay unread (at-least-once) instead of
 * retiring into a caller that never saw them.
 */
export type ResponseSocket = {
  readonly destroyed: boolean
  write(payload: string, callback?: (error?: Error | null) => void): unknown
}

export type DeliveryHooks = {
  /** The response could not be handed to the caller; the carried rows stay unread. `writeErrorCode` is the socket
   * error's code when the write itself failed (EPIPE, ERR_STREAM_WRITE_AFTER_END, …), absent otherwise. */
  onWithheld: (reason: string, writeErrorCode?: string) => void
  /** An acknowledgement threw after delivery, so its rows stay unread but the response did reach the caller. */
  onAcknowledgeFailed?: (error: unknown) => void
}

export function deliverResponseThenAcknowledge(
  socket: ResponseSocket,
  response: string,
  acknowledgeOnDelivery: readonly (() => void)[],
  hooks: DeliveryHooks,
): void {
  const withhold = (reason: string, writeErrorCode?: string): void => {
    if (acknowledgeOnDelivery.length > 0) hooks.onWithheld(reason, writeErrorCode)
  }
  if (socket.destroyed) {
    withhold("caller transport closed before the response")
    return
  }
  socket.write(response, (writeError?: Error | null) => {
    if (writeError !== undefined && writeError !== null) {
      withhold(`response write failed: ${writeError.message}`, (writeError as NodeJS.ErrnoException).code)
      return
    }
    if (socket.destroyed) {
      withhold("caller transport closed after the response")
      return
    }
    for (const acknowledge of acknowledgeOnDelivery) {
      try {
        acknowledge()
      } catch (error) {
        hooks.onAcknowledgeFailed?.(error)
      }
    }
  })
}
