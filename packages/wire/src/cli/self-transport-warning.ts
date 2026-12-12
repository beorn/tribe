/**
 * The warning a managed seat gets when the daemon reports its own tribe
 * transport is not connected (G9 P0 row 7).
 *
 * A seat's tribe adapter can die while the seat keeps working: one-shot CLI
 * calls still authenticate through launch authority, so sends and inbox reads
 * keep succeeding while nothing is pushed to it. The launch-scoped inbox read
 * (cli_inbox_status_by_launch_v1) carries `transport_state` only in that case,
 * and inbox-status and send both print this one line from it.
 *
 * `owner-unknown-no-transport` is NOT evidence a seat is down: it is the
 * projection for a session with no registered push transport, which is the
 * normal state of a pull seat that reads on demand. Say that, and ask for the
 * canonical read first; relaunch is the cure only for a seat that should be
 * pushed (#44670).
 */

/** Ask for a canonical read before calling the seat stale — a pull seat's
 *  reads are the truth, and the warning clears as soon as one reaches the
 *  daemon. */
const CANONICAL_READ =
  "Run a canonical inbox read (tribe inbox, or the MCP fetch) before treating its counts as stale."

const RELAUNCH =
  "If this seat should receive pushes, ask @chief to relaunch it, or reconnect its tribe MCP server with /mcp."

function cureFor(reason: string): string {
  switch (reason) {
    case "owner-unknown-no-transport":
      return (
        "No push transport is registered for this seat — that is the normal state of a pull seat, " +
        "which is pushed nothing and reads on demand. " +
        CANONICAL_READ +
        " " +
        RELAUNCH
      )
    case "registered-transport-pids-dead":
      return (
        "Its transport was registered, but the processes behind it are dead, so nothing is pushed and its inbox counts are stale. " +
        RELAUNCH
      )
    case "transport-carries-another-seats-identity":
      return (
        "A transport registered under this seat's name carried ANOTHER seat's identity and was refused; " +
        "nothing is pushed to this seat until it reconnects as itself. Reconnect the MCP server with /mcp " +
        "under this seat's name — do not relaunch blindly."
      )
    default:
      return "Nothing is pushed to it and its inbox counts may be stale. " + CANONICAL_READ + " " + RELAUNCH
  }
}

export function warnIfSelfTransportDown(
  command: string,
  status: {
    readonly session?: unknown
    readonly launch_id?: unknown
    readonly transport_state?: unknown
    readonly transport_reason?: unknown
  },
): void {
  if (status.transport_state === undefined) return
  console.error(
    `tribe ${command}: WARNING — this seat's push transport is ${String(status.transport_state)} ` +
      `(session ${String(status.session)}, launch ${String(status.launch_id)}, ${String(status.transport_reason)}). ` +
      cureFor(typeof status.transport_reason === "string" ? status.transport_reason : ""),
  )
}
