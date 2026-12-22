/**
 * A one-shot connection that speaks as its launch's live seat (25074 3d-1c, @cto 082a4259 (b)).
 *
 * The launch is the identity token's sid. The daemon answers which session holds that launch and under which
 * (launch_id, launch_parent_pid) tuple, and a one-shot that registers under the tuple fans into the live seat,
 * attributed and without takeover. The CLI's `tribe send` and the one service sender (service-send.ts) both register
 * this way, so a seat has one answer to "who am I on the wire" whichever path sends for it. Nothing here mints or
 * asserts a launch: the tuple is the daemon's own.
 */
import { mcpJsonContent } from "./cli/mcp-json-content.ts"
import {
  MANAGED_INBOX_TOKEN_REQUIRED,
  readIdentityTokenFromEnvironment,
  readLaunchIdFromToken,
} from "./lib/identity-token.ts"
import { TRIBE_NAME_ENV, TRIBE_SESSION_NAME_ENV } from "./lib/session-identity-env.ts"
import { TRIBE_PROTOCOL_VERSION, TRIBE_SUPPORTED_PROTOCOL_VERSIONS } from "./lib/socket.ts"

export type DaemonCall = (method: string, params: Record<string, unknown>) => Promise<unknown>

export type LaunchInboxTarget =
  | { readonly ok: true; readonly launchId: string; readonly idToken: string; readonly persona: string | undefined }
  | { readonly ok: false; readonly kind: "missing-token" | "malformed-token"; readonly reason: string }

/**
 * Extract the launch inbox target (`launchId`, `idToken`, and optional `persona` from
 * `TRIBE_SESSION_NAME` / `TRIBE_NAME`) from `env`. Shared by `cliInboxTargetParams`
 * (`read.ts`) and `resolveLaunchSeatFromEnvironment` (`service-send.ts`) so the CLI
 * and programmatic callers never drift (#26523).
 */
export function readLaunchInboxTargetFromEnvironment(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): LaunchInboxTarget {
  let launchId: string | null
  let idToken: string | null
  try {
    launchId = readLaunchIdFromToken(env)
    idToken = readIdentityTokenFromEnvironment(env)
  } catch (error) {
    return {
      ok: false,
      kind: "malformed-token",
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  const persona = env[TRIBE_SESSION_NAME_ENV]?.trim() || env[TRIBE_NAME_ENV]?.trim() || undefined
  if (launchId !== null && idToken !== null) {
    return { ok: true, launchId, idToken, persona }
  }
  return {
    ok: false,
    kind: "missing-token",
    reason: MANAGED_INBOX_TOKEN_REQUIRED,
  }
}

/**
 * The daemon's typed refusal for a launch whose every stored session lost its owner transport (25074, @cto P4): a
 * service after a wire restart, before it re-registers. `tribe send` exits {@link LAUNCH_UNROUTABLE_EXIT_CODE} on it
 * (EX_TEMPFAIL: try again) and names it `[launch-unroutable]`, so a caller re-registers and retries without matching
 * prose. Every other refusal keeps exit 1.
 */
export const LAUNCH_UNROUTABLE = "launch-unroutable"
export const LAUNCH_UNROUTABLE_EXIT_CODE = 75

/** Whether a daemon call failed with the {@link LAUNCH_UNROUTABLE} refusal. */
export function isLaunchUnroutable(error: unknown): boolean {
  const data = (error as { readonly data?: unknown } | null)?.data
  return typeof data === "object" && data !== null && (data as { readonly kind?: unknown }).kind === LAUNCH_UNROUTABLE
}

/** The seat holding a launch, the tuple a one-shot registers under to fan into it, and the daemon's full answer. */
export type LaunchSeat = Readonly<{
  session: string
  launchId: string
  launchParentPid: number
  status: Readonly<Record<string, unknown>>
}>

/**
 * Ask the daemon which seat holds `launchId`. `persona` narrows a launch that hosts several sessions; the daemon
 * ignores it for a sole one. Throws, naming the launch, when the daemon has no current session for it or answers
 * without the tuple.
 */
export async function resolveLaunchSeat(
  call: DaemonCall,
  launch: Readonly<{ launchId: string; idToken: string; persona?: string | null }>,
): Promise<LaunchSeat> {
  const status = mcpJsonContent(
    await call("cli_inbox_status_by_launch_v1", {
      launch_id: launch.launchId,
      id_token: launch.idToken,
      ...(launch.persona ? { persona: launch.persona } : {}),
    }),
  ) as Record<string, unknown>
  const session = status.session
  if (typeof session !== "string" || session.length === 0) {
    throw new Error(`daemon launch authority returned no current session for launch id ${launch.launchId}`)
  }
  const launchId = status.launch_id
  const launchParentPid = status.launch_parent_pid
  if (
    typeof launchId !== "string" ||
    launchId.length === 0 ||
    typeof launchParentPid !== "number" ||
    !Number.isSafeInteger(launchParentPid) ||
    launchParentPid <= 0
  ) {
    throw new Error(
      `daemon launch authority named ${session} for launch id ${launch.launchId} without its (launch_id, launch_parent_pid) tuple`,
    )
  }
  return { session, launchId, launchParentPid, status }
}

/** The register a one-shot sender makes: its name, token, and daemon-resolved launch tuple when it speaks as a seat. */
export function oneShotRegisterParams(
  as: Readonly<{ name: string; idToken?: string; launchId?: string; launchParentPid?: number }>,
  cwd: string = process.cwd(),
  pid: number = process.pid,
): Record<string, unknown> {
  return {
    name: as.name,
    ...(as.idToken === undefined ? {} : { idToken: as.idToken }),
    role: "member",
    domains: [],
    delivery: "pull",
    project: cwd,
    projectName: cwd.split("/").filter(Boolean).at(-1) ?? "unknown",
    pid,
    protocolVersion: TRIBE_PROTOCOL_VERSION - 1,
    supportedProtocolVersions: [...TRIBE_SUPPORTED_PROTOCOL_VERSIONS],
    ...(as.launchId !== undefined && as.launchParentPid !== undefined
      ? { launchId: as.launchId, launchParentPid: as.launchParentPid }
      : {}),
  }
}

/**
 * #44809 (@cto ruling c8c81c33): why a register reply left the socket an unidentified `pending-*` transport, which the
 * daemon refuses to send on (#38022); undefined when it is identified, or when a daemon that predates the field said nothing.
 */
export function unidentifiedSocketReason(
  reply: { readonly identified?: unknown; readonly identificationRefusal?: unknown } | null | undefined,
): string | undefined {
  if (reply?.identified !== false) return undefined
  return typeof reply.identificationRefusal === "string" && reply.identificationRefusal !== ""
    ? reply.identificationRefusal
    : "the daemon answered register with the socket still pending identification"
}
