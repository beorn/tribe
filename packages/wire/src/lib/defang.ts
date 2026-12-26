/**
 * Defang model input — strip transcript-shape from a string before it
 * lands in user-role context, breaking the autocatalytic role-prefix
 * hallucination trigger.
 *
 * This is the ONE implementation (E2): `packages/injection-envelope/src/defang.ts`
 * re-exports it, and the daemon takes the surrogate pattern from here.
 *
 * Three transformations, applied in order:
 *
 *   1. `[log-redacted]` substitution for `HH:MM:SS LEVEL <namespace>` line
 *      shapes.
 *   2. Zero-width-space defang of role-prefix literals at line starts.
 *   3. Cap consecutive newlines at 2 to suppress transcript layout.
 *   4. Replace any lone UTF-16 surrogate with U+FFFD — JSON.stringify of a
 *      lone surrogate becomes invalid JSON the Anthropic API rejects.
 */

import { INJECTION_TAG_NAMES } from "./injection-tags.ts"

export * from "./injection-tags.ts"

const LOG_LINE_RE = /\d{2}:\d{2}:\d{2}\s+(?:INFO|WARN|ERROR|DEBUG|TRACE)\s+\S+(?:\s[^\n]*)?/g

const ROLE_PREFIX_RE = /(^|\n)(Human|Assistant|User|H):(?=\s|$)/g

const ZWSP = String.fromCharCode(0x200b)

/** Characters nobody sees and a model still reads: zero-width space, word joiner, byte order mark, tag characters. The two joiners stay, emoji and some scripts need them. */
export const INVISIBLE_RE = /[\u200B\u2060\uFEFF\u{E0000}-\u{E007F}]/gu
/** Every character a screen may show as nothing, soft hyphen, joiners and variation selectors too. Look past them, don't remove them from ordinary text. */
export const UNSEEN_RE = /\p{Default_Ignorable_Code_Point}/gu

export const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

function defangRolePrefix(_match: string, lead: string, role: string): string {
  return `${lead}${role[0]}${ZWSP}${role.slice(1)}:`
}

/**
 * Apply transcript-shape defanging to a string bound for the model's
 * user-role context. Idempotent.
 */
export function defangModelInput(text: string): string {
  if (text.length === 0) return text
  return text
    .replace(LOG_LINE_RE, "[log-redacted]")
    .replace(ROLE_PREFIX_RE, defangRolePrefix)
    .replace(/\n{3,}/g, "\n\n")
    .replace(LONE_SURROGATE_RE, "�")
}

const UNSEEN = "\\p{Default_Ignorable_Code_Point}"
const SPELLED_TAGS = INJECTION_TAG_NAMES.map((tag) => [...tag].join(`${UNSEEN}*`)).join("|")
const STRUCTURAL_TAG_START_RE = new RegExp(
  `<(?=(?:[\\s${UNSEEN}]*/[\\s${UNSEEN}]*|${UNSEEN}*)(?:${SPELLED_TAGS})(?!${UNSEEN}*[\\w-]))`,
  "giu",
)

/**
 * Escape the `<` of every structural tag in one sender's words, also with unseen characters in it, so the words can't
 * open or close the frame around them. Nothing is taken out. Only for text BEFORE it is framed: our own frame is made
 * of these tags.
 */
export function escapeStructuralTags(text: string): string {
  return text.replace(STRUCTURAL_TAG_START_RE, "&lt;")
}
