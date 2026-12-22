/**
 * The text-defang implementation has ONE owner: `tribe-wire/lib/defang` (E2).
 * This module stays as the package's public path, re-exporting it rather than
 * keeping a second copy that only a comment kept identical.
 */
export { defangModelInput, LONE_SURROGATE_RE } from "tribe-wire/lib/defang"
