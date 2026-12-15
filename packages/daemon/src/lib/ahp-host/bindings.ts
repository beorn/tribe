/**
 * #40107 agent share: which Hightea member each seat of this host is, as Hightea last said.
 *
 * Hightea is the authority (@cto/hightea GO 1). An owner shares a listed seat into a team; the Gateway reserves the
 * member and tells this host with `x-ahpd/invokeOperation` agent-share bind (and unbind on removal), and re-sends the
 * whole active set in every initialize (`_meta["x-hh/computer-installation"].agentBindings`), which replaces this
 * store whole. Nothing local writes a binding.
 *
 * The store is `<stateDir>/bindings.json` (GO 3), named only by {@link bindingsPath} so a per-team state folder moves
 * it with its team. Written 0600, temp then rename. Memory is what routes for this run: a write that fails is said by
 * name (AHP_BINDINGS_WRITE_FAILED) and the binding still applies, since the Gateway re-sends the set on every connect.
 */
import { randomUUID } from "node:crypto"
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { HostRefusal, type HostTables, type SeatRoster } from "./contract.ts"
import { COMPUTER_PAIRING_CHANNEL, INVOKE_OPERATION_METHOD, registerOperation } from "./operations.ts"

/** The store's one path inside a state folder. Every reader and writer takes it from here. */
export function bindingsPath(stateDir: string): string {
  return join(stateDir, "bindings.json")
}

/** Hightea's limit on a member id and a native agent id (hi-ahp-ext computer-pairing.ts). */
const ID_MAX = 128

/** One Hightea member bound to one seat (its native agent id, the seat's name). */
export interface AgentBinding {
  readonly memberId: string
  readonly nativeAgentId: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isId = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= ID_MAX

export type BindingsRead =
  | { readonly ok: true; readonly bindings: readonly AgentBinding[]; readonly localAliases: readonly string[] }
  | { readonly ok: false; readonly message: string }

/**
 * Read a binding list as Hightea sends it (hi-ahp-ext ComputerAgentBindingsSchema): each `{memberId, nativeAgentId}`
 * or `{memberId, localAgentId}`, no other key, every member and every target once. A local-alias binding binds nothing
 * here: this host binds a member to a seat by native id only, and its aliases (#40107) prove its seat-file members, never
 * a seat to bind another member to. Its member is returned in `localAliases` to be said.
 */
export function parseAgentBindings(raw: unknown): BindingsRead {
  if (!Array.isArray(raw)) return { ok: false, message: "agentBindings must be an array" }
  const bindings: AgentBinding[] = []
  const localAliases: string[] = []
  const members = new Set<string>()
  const targets = new Set<string>()
  for (const [index, entry] of raw.entries()) {
    if (!isRecord(entry)) return { ok: false, message: `agentBindings[${index}] is not an object` }
    const extra = Object.keys(entry).filter((key) => !["memberId", "nativeAgentId", "localAgentId"].includes(key))
    if (extra.length > 0) return { ok: false, message: `agentBindings[${index}] has unknown keys: ${extra.join(", ")}` }
    if (!isId(entry.memberId)) {
      return { ok: false, message: `agentBindings[${index}].memberId must be a string of 1 to ${ID_MAX} characters` }
    }
    const native = entry.nativeAgentId
    const local = entry.localAgentId
    if ((native === undefined) === (local === undefined) || !isId(native ?? local)) {
      return { ok: false, message: `agentBindings[${index}] needs exactly one of nativeAgentId or localAgentId` }
    }
    const target = native === undefined ? `local:${String(local)}` : `native:${String(native)}`
    if (members.has(entry.memberId) || targets.has(target)) {
      return { ok: false, message: `agentBindings[${index}] repeats a member or an agent` }
    }
    members.add(entry.memberId)
    targets.add(target)
    if (native === undefined) localAliases.push(entry.memberId)
    else bindings.push({ memberId: entry.memberId, nativeAgentId: String(native) })
  }
  return { ok: true, bindings, localAliases }
}

/** Read the store's text: `{v: 1, bindings: [...]}`. */
export function parseBindingsFile(text: string): BindingsRead {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { ok: false, message: `not JSON (${error instanceof Error ? error.message : String(error)})` }
  }
  if (!isRecord(parsed) || parsed.v !== 1) return { ok: false, message: "not a v 1 bindings file" }
  return parseAgentBindings(parsed.bindings)
}

export interface BindingStoreOptions {
  readonly stateDir: string
  /** Said by name: the store read at start, a read that failed, a write that failed. */
  readonly log: (level: "info" | "error", line: string) => void
}

export interface BindingStore {
  all(): readonly AgentBinding[]
  /** Replace the whole set (initialize). Persists, then notifies. */
  replace(bindings: readonly AgentBinding[]): void
  /** Add one binding (agent-share bind). The caller has checked it conflicts with nothing. */
  add(binding: AgentBinding): void
  /** Remove one binding (agent-share unbind); false when this exact binding is not held. */
  remove(binding: AgentBinding): boolean
  onChange(fn: () => void): () => void
}

/**
 * The store at {@link bindingsPath}, read once at start. A missing file is no bindings yet; one that cannot be read is
 * said by name (AHP_BINDINGS_UNREADABLE) and starts empty until the Gateway's next initialize sends the set again.
 */
export function loadBindingStore(options: BindingStoreOptions): BindingStore {
  const path = bindingsPath(options.stateDir)
  let bindings: readonly AgentBinding[] = []
  try {
    const read = parseBindingsFile(readFileSync(path, "utf8"))
    if (read.ok) {
      bindings = read.bindings
      options.log("info", `ahp-host: read ${String(bindings.length)} agent binding(s) from ${path}`)
    } else {
      options.log(
        "error",
        `ahp-host: AHP_BINDINGS_UNREADABLE: ${path}: ${read.message}; no binding holds until the Gateway sends the set`,
      )
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "ENOENT") {
      options.log(
        "error",
        `ahp-host: AHP_BINDINGS_UNREADABLE: cannot read ${path} (${code ?? String(error)}); no binding holds until the Gateway sends the set`,
      )
    }
  }
  const listeners = new Set<() => void>()
  const set = (next: readonly AgentBinding[]) => {
    bindings = next
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify({ v: 1, bindings: next }, null, 2)}\n`, { mode: 0o600, flag: "wx" })
      renameSync(temp, path)
    } catch (error) {
      rmSync(temp, { force: true })
      const why = error instanceof Error ? error.message : String(error)
      options.log(
        "error",
        `ahp-host: AHP_BINDINGS_WRITE_FAILED: ${path} was not written (${why}); the ${String(next.length)} binding(s) hold for this run only`,
      )
    }
    listeners.forEach((listener) => listener())
  }
  const same = (left: AgentBinding, right: AgentBinding) =>
    left.memberId === right.memberId && left.nativeAgentId === right.nativeAgentId
  return {
    all: () => bindings,
    replace: (next) => set([...next]),
    add: (binding) => set([...bindings.filter((held) => !same(held, binding)), binding]),
    remove(binding) {
      if (!bindings.some((held) => same(held, binding))) return false
      set(bindings.filter((held) => !same(held, binding)))
      return true
    },
    onChange(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}

/** The share operation (hi-ahp-ext COMPUTER_AGENT_SHARE_OPERATION); the channel and method live in operations.ts. */
export { COMPUTER_PAIRING_CHANNEL, INVOKE_OPERATION_METHOD }
export const AGENT_SHARE_OPERATION = "agent-share"

export interface AgentShareInput {
  readonly action: "bind" | "unbind"
  readonly memberId: string
  readonly nativeAgentId?: string
  readonly localAgentId?: string
}

/**
 * Read an `x-ahpd/invokeOperation` frame's params (hi-ahp-ext ComputerAgentShareOperationSchema). Any other channel or
 * operation is refused OPERATION_NOT_ALLOWLISTED (as ahpd-ext-hi refuses a pair it cannot serve); a share input of
 * the wrong shape OPERATION_SHAPE_INVALID.
 */
export function agentShareInput(params: unknown): AgentShareInput {
  if (
    !isRecord(params) ||
    params.channel !== COMPUTER_PAIRING_CHANNEL ||
    params.operationId !== AGENT_SHARE_OPERATION
  ) {
    throw new HostRefusal(
      "OPERATION_NOT_ALLOWLISTED",
      `this Tribe host serves only ${AGENT_SHARE_OPERATION} on ${COMPUTER_PAIRING_CHANNEL}`,
    )
  }
  const input = params.input
  const shape = () =>
    new HostRefusal(
      "OPERATION_SHAPE_INVALID",
      `${AGENT_SHARE_OPERATION} takes {action: bind|unbind, memberId, nativeAgentId or localAgentId}`,
    )
  if (!isRecord(input) || (input.action !== "bind" && input.action !== "unbind") || !isId(input.memberId)) throw shape()
  const extra = Object.keys(input).filter(
    (key) => !["action", "memberId", "nativeAgentId", "localAgentId"].includes(key),
  )
  const native = input.nativeAgentId
  const local = input.localAgentId
  if (extra.length > 0 || (native === undefined) === (local === undefined) || !isId(native ?? local)) throw shape()
  return {
    action: input.action,
    memberId: input.memberId,
    ...(native === undefined ? { localAgentId: String(local) } : { nativeAgentId: String(native) }),
  }
}

export interface AgentShareOptions {
  readonly store: BindingStore
  readonly roster: SeatRoster
  /**
   * The names of the sessions connected to this Tribe now. A bind of one the seat file does not list is answered
   * LOCAL_AGENT_UNKNOWN like any unknown name, and only this host's log says it is a live session (pmr-1211-J LOW 2).
   */
  readonly presence: () => readonly string[]
  readonly log: (level: "info" | "error", line: string) => void
  /**
   * #44572 (@cto/hightea condition 4): this team's local agents by alias: localAgentId(key, memberId) recomputed for
   * each of this team's seats that names a memberId, to that seat. A share naming {localAgentId} binds only on an exact
   * match here; absent, or no match, it is LOCAL_AGENT_UNKNOWN and binds nothing.
   */
  readonly localAgents?: () => ReadonlyMap<string, string>
}

/** The seat a share's local alias names in this team (exact match), or a refusal by name; never a guess. */
function resolveLocalAgent(localAgentId: string, options: Pick<AgentShareOptions, "localAgents">): string {
  const seat = options.localAgents?.().get(localAgentId)
  if (seat === undefined) {
    throw new HostRefusal("LOCAL_AGENT_UNKNOWN", `this Tribe host has no local agent ${localAgentId} in this team`)
  }
  return seat
}

/**
 * The agent-share answer (ahpd-ext-hi computer-agent-mappings.ts apply): a bind of a seat to a member is accepted, an
 * exact repeat too; a seat bound to another member, or a member bound to another seat, is AGENT_SHARE_CONFLICT; an
 * agent that is no seat is LOCAL_AGENT_UNKNOWN. pmr-1211-J LOW 2: that holds for a live Tribe session the seat file does
 * not list too, so the Gateway cannot learn which local session names are live; the local log alone names it
 * (AGENT_SHARE_NOT_LISTED). An unbind of a binding not held is accepted and changes nothing.
 */
export function applyAgentShare(input: AgentShareInput, options: AgentShareOptions): { readonly status: "accepted" } {
  const { store, roster, log } = options
  const accepted = { status: "accepted" } as const
  if (input.localAgentId !== undefined && input.action === "unbind") {
    // An unbind by alias that names no seat here holds no binding: accepted, nothing changes.
    const seat = options.localAgents?.().get(input.localAgentId)
    return seat === undefined
      ? accepted
      : applyAgentShare({ action: "unbind", memberId: input.memberId, nativeAgentId: seat }, options)
  }
  // #44572 condition 4: a local alias resolves to this team's seat by exact recomputation, or is refused by name.
  const native = input.localAgentId === undefined ? input.nativeAgentId : resolveLocalAgent(input.localAgentId, options)
  if (input.action === "unbind") {
    if (native !== undefined && store.remove({ memberId: input.memberId, nativeAgentId: native })) {
      log("info", `ahp-host: Hightea unbound member ${input.memberId} from seat ${native}`)
    }
    return accepted
  }
  if (native === undefined) {
    throw new HostRefusal("LOCAL_AGENT_UNKNOWN", "the share names no local agent")
  }
  if (roster.bySeat(native) === undefined) {
    if (options.presence().includes(native)) {
      log(
        "info",
        `ahp-host: AGENT_SHARE_NOT_LISTED: Hightea asked to bind member ${input.memberId} to ${native}, a Tribe session here that the seat file does not list for this team; answered LOCAL_AGENT_UNKNOWN`,
      )
    }
    throw new HostRefusal("LOCAL_AGENT_UNKNOWN", `${native} is no seat of this Tribe host`)
  }
  const held = store.all()
  if (held.some((binding) => binding.memberId === input.memberId && binding.nativeAgentId === native)) return accepted
  const seatHeld = held.find((binding) => binding.nativeAgentId === native)
  if (seatHeld !== undefined) {
    throw new HostRefusal("AGENT_SHARE_CONFLICT", `seat ${native} is bound to member ${seatHeld.memberId}`)
  }
  const memberHeld = held.find((binding) => binding.memberId === input.memberId)
  if (memberHeld !== undefined) {
    throw new HostRefusal(
      "AGENT_SHARE_CONFLICT",
      `member ${input.memberId} is bound to seat ${memberHeld.nativeAgentId}`,
    )
  }
  store.add({ memberId: input.memberId, nativeAgentId: native })
  log("info", `ahp-host: Hightea bound member ${input.memberId} to seat ${native}`)
  return accepted
}

/** The agent-share operation on the host tables (operations.ts). Only the Gateway link reaches it: no local command binds. */
export function registerAgentShare(tables: HostTables, options: () => AgentShareOptions): void {
  registerOperation(tables, AGENT_SHARE_OPERATION, (params) => applyAgentShare(agentShareInput(params), options()))
}

/**
 * Replace the store with an initialize's `agentBindings` (absent: the Gateway sent none, the empty set). A list this
 * host cannot read refuses the initialize COMPUTER_AGENT_RECONCILIATION_INVALID, as ahpd-ext-hi does, and changes
 * nothing. Bindings to a seat the seat file lists now are kept (@cto/hightea, as ahpd-ext-hi reconcile drops an unknown
 * target). #45350: so is a binding to an agent that is a live session here right now, even though this team's seat file
 * does not list it — the moved seat that keeps the Hightea member Hightea bound to it and reads its chats as that member
 * (chat-read.ts). The rest are said in one line and never stored, so a seat added later under the same name does not
 * inherit that member once its session is gone; its owner shares it again. A local alias binds nothing and is said.
 *
 * pmr-1211-J LOW 1: while the seat file does not read (`roster.reading().state` is not "ok"; a daemon that started with
 * it missing or invalid has no seats at all), the set is kept whole, since filtering it against no seats would persist
 * [] and unmap every shared seat. `unfiltered` is then true, and the caller filters on the file's next good read
 * ({@link dropUnlistedBindings}).
 */
export function reconcileAgentBindings(
  raw: unknown,
  options: Omit<AgentShareOptions, "roster"> & {
    readonly roster: SeatRoster & { reading?(): { readonly state: string } }
  },
): { readonly unfiltered: boolean } {
  const read = parseAgentBindings(raw ?? [])
  if (!read.ok) throw new HostRefusal("COMPUTER_AGENT_RECONCILIATION_INVALID", read.message)
  for (const memberId of read.localAliases) {
    options.log(
      "error",
      `ahp-host: LOCAL_AGENT_UNKNOWN: Hightea binds member ${memberId} to a local agent alias, and this Tribe host binds by native agent id only; it wakes nothing here`,
    )
  }
  const seatFile = options.roster.reading?.().state ?? "ok"
  if (seatFile !== "ok") {
    options.store.replace(read.bindings)
    options.log(
      "info",
      `ahp-host: Hightea's initialize set ${String(read.bindings.length)} agent binding(s), kept whole while the seat file reads ${seatFile}; they are matched to its seats on its next good read`,
    )
    return { unfiltered: true }
  }
  const kept = listedBindings(read.bindings, options)
  options.store.replace(kept)
  options.log("info", `ahp-host: Hightea's initialize set ${String(kept.length)} agent binding(s)`)
  return { unfiltered: false }
}

/**
 * The bindings to keep: a seat the seat file lists now, or (#45350) a live session this team's seat file does not list —
 * the moved seat that keeps reading as its bound member. The rest are said in one line.
 */
function listedBindings(
  bindings: readonly AgentBinding[],
  options: Pick<AgentShareOptions, "roster" | "log" | "presence">,
): readonly AgentBinding[] {
  const live = new Set(options.presence())
  const kept = bindings.filter(
    (binding) => options.roster.bySeat(binding.nativeAgentId) !== undefined || live.has(binding.nativeAgentId),
  )
  const dropped = bindings.filter((binding) => !kept.includes(binding))
  if (dropped.length > 0) {
    options.log(
      "error",
      `ahp-host: LOCAL_AGENT_UNKNOWN: dropped ${String(dropped.length)} binding(s) Hightea sent for seats the seat file does not list and this host runs no session for: ${dropped.map((binding) => `${binding.memberId}→${binding.nativeAgentId}`).join(", ")}; those members are not ready on this host until shared again`,
    )
  }
  const unlisted = kept.filter((binding) => options.roster.bySeat(binding.nativeAgentId) === undefined)
  if (unlisted.length > 0) {
    options.log(
      "info",
      `ahp-host: kept ${String(unlisted.length)} binding(s) for live sessions the seat file does not list: ${unlisted.map((binding) => `${binding.memberId}→${binding.nativeAgentId}`).join(", ")}; they read as their member and route nothing`,
    )
  }
  return kept
}

/** pmr-1211-J LOW 1: on the seat file's first good read after an unfiltered reconcile, drop what it does not list. */
export function dropUnlistedBindings(options: AgentShareOptions): void {
  const held = options.store.all()
  const kept = listedBindings(held, options)
  if (kept.length !== held.length) options.store.replace(kept)
}
