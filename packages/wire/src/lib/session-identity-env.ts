/**
 * Tribe's session identity variable names, and the harness session and bead actor names tribe strips with them,
 * each defined once (25074 one stripper S2c, @cto 559259ad, c04ba94d). This leaf has no imports; a new package
 * edge imports its lib subpath instead of tribe-wire's index. Existing readers can use the index re-exports.
 * launch-environment.ts builds the stripper list from these constants and re-exports them.
 */

export const TRIBE_LAUNCH_PARENT_PID_ENV = "TRIBE_LAUNCH_PARENT_PID"
export const TRIBE_ACCOUNT_ENV = "TRIBE_ACCOUNT"
export const TRIBE_DOMAINS_ENV = "TRIBE_DOMAINS"
export const TRIBE_NAME_ENV = "TRIBE_NAME"
export const TRIBE_PLUGIN_ADAPTER_CHILD_ENV = "TRIBE_PLUGIN_ADAPTER_CHILD"
export const TRIBE_PLUGIN_ADAPTER_EXIT_RECORD_ENV = "TRIBE_PLUGIN_ADAPTER_EXIT_RECORD"
export const TRIBE_PLUGIN_ANNOUNCED_DELIVERY_ENV = "TRIBE_PLUGIN_ANNOUNCED_DELIVERY"
export const TRIBE_PLUGIN_PROVIDER_PARENT_PID_ENV = "TRIBE_PLUGIN_PROVIDER_PARENT_PID"
export const TRIBE_PLUGIN_REEXEC_EXIT_CODE_ENV = "TRIBE_PLUGIN_REEXEC_EXIT_CODE"
export const TRIBE_PLUGIN_PERSONA_REFUSAL_EXIT_CODE_ENV = "TRIBE_PLUGIN_PERSONA_REFUSAL_EXIT_CODE"
export const TRIBE_PLUGIN_RESUME_JOINED_ENV = "TRIBE_PLUGIN_RESUME_JOINED"
/** #42077: the supervisor answered the host while degraded; this is the digest of the tool catalog it served. */
export const TRIBE_PLUGIN_HANDOVER_CATALOG_ENV = "TRIBE_PLUGIN_HANDOVER_CATALOG"
/** #42077: the host's own initialize params (JSON), which the degraded supervisor answered and kept for the adapter. */
export const TRIBE_PLUGIN_HOST_INITIALIZE_ENV = "TRIBE_PLUGIN_HOST_INITIALIZE"
export const TRIBE_PROVIDER_ENV = "TRIBE_PROVIDER"
export const TRIBE_ROLE_ENV = "TRIBE_ROLE"
export const TRIBE_SESSION_NAME_ENV = "TRIBE_SESSION_NAME"
export const TRIBE_SLA_ROLE_ENV = "TRIBE_SLA_ROLE"
export const TRIBE_TAKEOVER_ENV = "TRIBE_TAKEOVER"
export const CLAUDE_SESSION_ID_ENV = "CLAUDE_SESSION_ID"
export const CLAUDE_SESSION_NAME_ENV = "CLAUDE_SESSION_NAME"
export const BD_ACTOR_ENV = "BD_ACTOR"
