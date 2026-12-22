import { createHash } from "node:crypto"

/** The daemon's legacy message cap, mirrored client-side to fail before truncation. */
export const CLIENT_MESSAGE_MAX_LENGTH = 4096

// Keep sizing aligned with the daemon's sanitizer without importing daemon code
// into the reusable wire package.
// oxlint-disable-next-line no-control-regex -- mirrors the daemon boundary sanitizer.
const STRIPPED_CONTROL_CHARS = /[\u0000-\u0009\u000B-\u001F\u007F]/g

/** Return an actionable refusal, or null when the daemon will not truncate this message. */
export function oversizedMessageError(message: string): string | null {
  const length = message.replace(STRIPPED_CONTROL_CHARS, "").length
  if (length <= CLIENT_MESSAGE_MAX_LENGTH) return null
  return (
    `tribe.send: message too large - ${length} characters, over the ${CLIENT_MESSAGE_MAX_LENGTH}-character cap. ` +
    "On the CLI send it with --body-file <path>, which sends a long file's first lines, its path and its sha256. " +
    `Otherwise save the exact content to a file and send a pointer: file:///absolute/path/to/message sha256:${sha256Hex(message)}.`
  )
}

/** A --body-file body: the file's text without its trailing newlines when it fits the cap, else its first lines, then
 * the file's path and the sha256 of its exact bytes, so `sha256sum <path>` matches and the reader opens the rest. The
 * trimmed body always fits, so a file never needs a hand-made pointer. */
export function fileBodyWithinCap(raw: string, absolutePath: string): string {
  const text = raw.replace(/\n+$/u, "")
  if (oversizedMessageError(text) === null) return text
  const length = text.replace(STRIPPED_CONTROL_CHARS, "").length
  const pointer = `\n…\n[the whole text, ${length} characters: file://${absolutePath} sha256:${sha256Hex(raw)}]`
  const room = CLIENT_MESSAGE_MAX_LENGTH - pointer.length
  let head = ""
  for (const line of text.split("\n")) {
    const next = head === "" ? line : `${head}\n${line}`
    if (next.replace(STRIPPED_CONTROL_CHARS, "").length > room) break
    head = next
  }
  if (head === "") head = text.slice(0, room)
  return head + pointer
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}
