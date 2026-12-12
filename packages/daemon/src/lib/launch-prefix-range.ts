/**
 * Half-open upper bound for a prefix match, so prefix queries stay index-usable.
 *
 * A prefix test written as `substr(col, 1, length($p)) = $p` — or as
 * `LIKE $p || '%'` — applies a function to the indexed column, which forces
 * SQLite to evaluate it row by row over the whole table. The equivalent range
 * `$p <= col < upper($p)` touches exactly the same rows while remaining a
 * range scan an index on `col` can serve.
 *
 * The bound is the prefix with its last code point incremented: every string
 * beginning with the prefix sorts at or after the prefix and strictly before
 * that successor under BINARY collation, which is SQLite's default and the
 * collation these columns use.
 */

/**
 * Returns the exclusive upper bound for `prefix`, or null when no bound exists
 * (an empty prefix matches everything, so a range cannot narrow it, and the
 * caller must not silently turn that into a query matching nothing).
 */
const MAX_CODE_POINT = 0x10ffff

export function derivedLaunchPrefixUpperBound(prefix: string): string | null {
  if (prefix.length === 0) return null
  const codePoints = [...prefix]
  // A trailing U+10FFFF has no in-range successor, and appending another maximum
  // character does NOT bound the prefix from above: a longer string that begins
  // with the prefix differs at the next position with a SMALLER code point, so it
  // sorts before `prefix + U+10FFFF` and the append would drop it. Carry into the
  // last smaller code point instead.
  while (codePoints.length > 0 && codePoints[codePoints.length - 1]!.codePointAt(0) === MAX_CODE_POINT) {
    codePoints.pop()
  }
  const last = codePoints.pop()
  if (last === undefined) return null // every code point is U+10FFFF: no upper bound exists
  const lastCode = last.codePointAt(0)
  if (lastCode === undefined) return null
  // Surrogates (U+D800..U+DFFF) are not scalar values; step over the gap.
  const next = lastCode + 1
  const successor = next >= 0xd800 && next <= 0xdfff ? 0xe000 : next
  return codePoints.join("") + String.fromCodePoint(successor)
}
