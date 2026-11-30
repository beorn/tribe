/**
 * Socket path discovery — XDG-aware resolution for daemon and peer sockets.
 *
 * Priority for the main daemon socket: explicit arg > TRIBE_SOCKET env >
 * `$XDG_RUNTIME_DIR/tribe.sock` > `$HOME/.local/share/tribe/tribe.sock`.
 *
 * Peer sockets (direct proxy-to-proxy) are derived from a session id and
 * always live in the same XDG runtime / share dir as the main socket.
 */

import { resolve } from "node:path"

/** Capture the path and its source together before dialing. */
export function resolveSocketTarget(socketArg?: string): { socketPath: string; socketSource: string } {
  if (socketArg != null) return { socketPath: socketArg, socketSource: "explicit socket path" }
  const override = process.env.TRIBE_SOCKET
  if (override) return { socketPath: override, socketSource: "TRIBE_SOCKET" }

  const xdg = process.env.XDG_RUNTIME_DIR
  if (xdg) return { socketPath: resolve(xdg, "tribe.sock"), socketSource: "default $XDG_RUNTIME_DIR/tribe.sock" }
  const home = process.env.HOME
  return {
    socketPath: resolve(home ?? "/tmp", ".local/share/tribe/tribe.sock"),
    socketSource:
      home === undefined ? "default /tmp/.local/share/tribe/tribe.sock" : "default $HOME/.local/share/tribe/tribe.sock",
  }
}

/** Resolve daemon socket path. Priority: flag > env > user-level (default) */
export function resolveSocketPath(socketArg?: string): string {
  return resolveSocketTarget(socketArg || undefined).socketPath
}

/** Resolve peer socket path for direct proxy-to-proxy connections */
export function resolvePeerSocketPath(sessionId: string): string {
  const xdg = process.env.XDG_RUNTIME_DIR
  const dir = xdg ?? resolve(process.env.HOME ?? "/tmp", ".local/share/tribe")
  return resolve(dir, `s-${sessionId.slice(0, 12)}.sock`)
}
