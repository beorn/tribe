import { inspect } from "node:util"

/** What one kind of key or token looks like in a text. */
export interface KeyShape {
  readonly name: string
  readonly re: RegExp
  /** Made-up values that are never counted or hidden. */
  readonly fixtures?: readonly RegExp[]
  /** The group that holds the value; group one, the name in front of it, stays. */
  readonly valueGroup?: 2 | 4
  /** A text without this can't hold the shape, so the slower expression isn't run on it. */
  readonly requires?: RegExp
  /** Asked of a value that only its name gives away. */
  readonly looksRight?: (value: string) => boolean
}

/** JSON packed into JSON doubles its backslashes, so 64 reach six times. An endless run would make the search endless too. */
const BACKSLASHES = String.raw`\\{1,64}`

/** A quotation mark, with the backslashes it gets inside JSON. */
export const QUOTE = String.raw`(?:${BACKSLASHES})?["']`

/** A line break as such or as JSON writes it, however often it was packed. */
const LINE_BREAK = String.raw`(?:\r?\n|\r(?!\n)|${BACKSLASHES}[nr])`

/** How a private-key block is written, also for a reader that takes a file line by line. */
export const PEM = {
  maxBytes: 64 * 1024,
  header: ["-----BEGIN ([A-Z0-9 ]*PRIVATE", "KEY)-----"].join(" "),
  line: String.raw`[ \t]*(?:[A-Za-z0-9+/]|${BACKSLASHES}/){4,}={0,2}[ \t]*`,
  metadata: String.raw`[ \t]*[A-Za-z][A-Za-z0-9-]*:(?:(?!${LINE_BREAK})[^\r\n])*`,
} as const
const PEM_METADATA = String.raw`(?:${LINE_BREAK}${PEM.metadata}){0,20}`
const PEM_BODY = String.raw`${LINE_BREAK}(?:[ \t]*${LINE_BREAK})*${PEM.line}`

/** A key starts after a sign it can't contain, or after an escaped one: in JSON the n of \n stands right before it. */
export const startOf = (own: string): string => String.raw`(?:(?<![${own}])|(?<=\\(?:[nrt0]|x00|u0000)))`

const prefixed = (key: RegExp): RegExp => new RegExp(startOf("A-Za-z0-9_-") + key.source, "g")

const ENCODED_PEM_HEADERS = ["", "RSA ", "EC ", "DSA ", "OPENSSH ", "ENCRYPTED "].map((kind) => {
  const header = Buffer.from(["-----", "BEGIN ", kind, "PRIVATE KEY"].join(""))
  return header.subarray(0, header.length - (header.length % 3)).toString("base64")
})
const BASE64_LETTER = "[A-Za-z0-9+/_-]"
const NEXT_ENCODED_LINE = String.raw`(?:${LINE_BREAK})+[ \t]*`
const LAST_ENCODED_LINE = `(?:(?:${BASE64_LETTER}{4})*(?:${BASE64_LETTER}{2}==|${BASE64_LETTER}{3}=)|(?:${BASE64_LETTER}{4}){2,})`
const ENCODED_PEM = String.raw`(?:${ENCODED_PEM_HEADERS.join("|")})${BASE64_LETTER}*={0,2}(?:${NEXT_ENCODED_LINE}${BASE64_LETTER}{60,}={0,2})*(?:${NEXT_ENCODED_LINE}${LAST_ENCODED_LINE}(?=$|${LINE_BREAK}|${QUOTE}))?`

/**
 * Keys that show what they are by their beginning, and private keys as whole blocks: to hide only the first line of a
 * block would leave the key and take away the sign that it's there. Each beginning is written out and needs a border in
 * front of it, because packed text holds `sk-` or `ghp_` by chance.
 */
export const KEY_SHAPES: readonly KeyShape[] = [
  { name: "anthropic", re: prefixed(/sk-ant-[A-Za-z0-9_-]{16,}/), fixtures: [/sk-ant-(FAKE|TEST|EXAMPLE)/i] },
  { name: "openai", re: prefixed(/sk-(?!ant-)[A-Za-z0-9]{32,}/), fixtures: [/sk-(FAKE|TEST|EXAMPLE)/i] },
  {
    name: "openai-prefixed",
    re: prefixed(/sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/),
    fixtures: [/sk-(?:proj|svcacct|admin)-(FAKE|TEST|EXAMPLE)/i],
  },
  { name: "xai", re: prefixed(/xai-[A-Za-z0-9]{20,}/), fixtures: [/xai-(FAKE|TEST|EXAMPLE)/i] },
  { name: "aws-akia", re: /AKIA[0-9A-Z]{16}/g, fixtures: [new RegExp(["^AKIA", "IOSFODNN7EXAMPLE$"].join(""))] },
  {
    // An app's number, then a signed token: https://github.blog/changelog/2026-04-24-notice-about-upcoming-new-format-for-github-app-installation-tokens/
    name: "github-app",
    re: prefixed(/gh[pousr]_(?:[A-Za-z0-9]{1,40}_)?eyJ[A-Za-z0-9_-]{15,}(?:\.[A-Za-z0-9_-]+){0,2}/),
  },
  { name: "github-pat", re: prefixed(/github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{20,}/) },
  { name: "github-pat", re: prefixed(/gh[pousr]_[A-Za-z0-9]{36,}/), fixtures: [/^gh[pousr]_(A{4}|a{4}|ABCDEFGH)/] },
  { name: "slack", re: prefixed(/xox[baprs]-[A-Za-z0-9-]{10,}/) },
  { name: "google-api", re: prefixed(/AIza[0-9A-Za-z_-]{35}/) },
  { name: "openrouter", re: prefixed(/sk-or-v1-[a-f0-9]{48,}/) },
  {
    name: "workos",
    re: prefixed(/sk_(?:test|live)_[A-Za-z0-9]{24,}/),
    fixtures: [/sk_(?:test|live)_(FAKE|TEST|EXAMPLE)/i],
  },
  {
    name: "google-oauth",
    re: prefixed(/GOCSPX-[A-Za-z0-9_-]{24,}/),
    fixtures: [/GOCSPX-(FAKE|TEST|EXAMPLE)/i],
  },
  {
    name: "private-key",
    re: new RegExp(
      String.raw`${PEM.header}${PEM_METADATA}(?:${PEM_BODY})+(?:${LINE_BREAK}[ \t]*)+-----END \1-----`,
      "g",
    ),
  },
  {
    /** A block whose end is cut off. */
    name: "private-key-open",
    re: new RegExp(String.raw`${PEM.header}${PEM_METADATA}(?:${PEM_BODY})+(?=$|${LINE_BREAK}|${QUOTE})`, "g"),
  },
  { name: "private-key-encoded", re: new RegExp(ENCODED_PEM, "g") },
]

const NOT_A_NAME = String.raw`(?![A-Z][A-Z0-9_]*=)`
const CUT_OFF = String.raw`(?:…|${BACKSLASHES}u2026)\d+ (?:chars|tokens) truncated(?:…|${BACKSLASHES}u2026)`
const LINE_NUMBER = String.raw`\d+(?:[:|→\t-]|${BACKSLASHES}(?:t|u2192))`
const NEXT_LINE = String.raw`[ \t│|]*${LINE_BREAK}(?:${LINE_NUMBER}|\d+ |[ \t│|>+-]|${BACKSLASHES}t){0,40}`
const PACKED_LINE = String.raw`${NOT_A_NAME}(?=[a-z0-9_-]*[A-Z])(?=[A-Z0-9_-]*[a-z])[A-Za-z0-9_-]{20,}={0,2}(?=[\s"'\\]|$)`
const KEY_LINE = String.raw`${NOT_A_NAME}(?=[A-Za-z0-9_-]*[0-9]|[A-Z0-9_-]*[a-z][a-z0-9_-]*[A-Z])(?:[A-Za-z0-9_-]{8,}|[A-Za-z0-9_.-]{40,})={0,2}(?=[ \t]*(?:${LINE_BREAK}|${QUOTE}|$))`

/** direnv's DIRENV_DIFF packs every variable it changed, so also every key among them. */
export const PACKED_ENV: KeyShape = {
  name: "packed-env",
  requires: /DIRENV_DIFF/,
  re: new RegExp(
    String.raw`(DIRENV_DIFF(?:${QUOTE})?[ \t]*[:=,][ \t]*\$?(?:${QUOTE})?)(e[AFJN][A-Za-z0-9_-]{20,}={0,2}(?:(?:${NEXT_LINE}|${CUT_OFF})${PACKED_LINE})*)`,
    "g",
  ),
  valueGroup: 2,
}

/** The rest of a key that a terminal broke over several lines. It starts from the token of the first line, so it runs last. */
export const BROKEN_KEY: KeyShape = {
  name: "broken-key",
  requires: /«REDACTED:/,
  re: new RegExp(
    String.raw`(«REDACTED:(?!private-key)[a-z-]+(?:#\d+)?»)((?:${LINE_BREAK}(?:[ \t]*${LINE_NUMBER}[ \t]*)?${KEY_LINE})+)`,
    "g",
  ),
  valueGroup: 2,
}

/** True where the shape can stand in this text at all. */
export const canHold = (shape: KeyShape, text: string): boolean =>
  shape.requires === undefined || shape.requires.test(text)

/** True for a value that is known to be made up. */
export const isMadeUp = (shape: KeyShape, value: string): boolean => (shape.fixtures ?? []).some((f) => f.test(value))

/** True for a private-key block over 64 KiB: it is left as it is, for its owner to look at. */
export const isOversizedPem = (shape: KeyShape, value: string): boolean =>
  shape.name.startsWith("private-key") && Buffer.byteLength(value) > PEM.maxBytes

const LONG_BASE64 = `(?!sk-|xai-|xox|gh[pousr]_|${ENCODED_PEM_HEADERS.join("|")})[A-Za-z0-9+/_-]{200,}={0,2}`
const SEALED_FIELD_NAMES = ["data", "base64", "signature", "thinkingSignature", "thoughtSignature", "encrypted_content"]
const SEALED_VALUES = [
  new RegExp(
    String.raw`(((?:${BACKSLASHES})?")(?:${SEALED_FIELD_NAMES.join("|")})\2\s*:\s*\2)(${LONG_BASE64})(?=\2)`,
    "g",
  ),
  new RegExp(`(data:()image/[a-z0-9.+-]+;base64,)(${LONG_BASE64})`, "g"),
]

/** Takes pictures and signatures out of the text for the time of the search: no key stands in them, and they are long. */
export function setAsideSealedValues(text: string): { rest: string; putBack: (changed: string) => string } {
  const values: string[] = []
  let rest = text
  for (const sealed of SEALED_VALUES) {
    rest = rest.replace(
      sealed,
      (_all, before: string, _quote: string, value: string) => `${before}«\0${values.push(value) - 1}\0»`,
    )
  }
  return { rest, putBack: (changed) => changed.replace(/«\0(\d+)\0»/g, (mark, n: string) => values[Number(n)] ?? mark) }
}

/** Puts a token in the place of every key of these shapes; the text around it stays. */
export function replaceKeys(
  original: string,
  shapes: readonly KeyShape[],
  token: (shape: KeyShape, value: string) => string,
): string {
  const { rest, putBack } = setAsideSealedValues(original)
  let out = rest
  for (const shape of shapes) {
    if (!canHold(shape, out)) continue
    out = out.replace(shape.re, (...args: unknown[]) => {
      const value = args[shape.valueGroup ?? 0] as string
      const isOne = shape.looksRight?.(value) ?? true
      if (!isOne || isMadeUp(shape, value) || isOversizedPem(shape, value)) return args[0] as string
      return (shape.valueGroup !== undefined ? (args[1] as string) : "") + token(shape, value)
    })
  }
  return putBack(out)
}

const PIECE = /[A-Za-z0-9]{12,}/g
const CHANGE = /[a-z](?=[A-Z0-9])|[A-Z](?=[a-z0-9])|[0-9](?=[A-Za-z])/g
const HEX = /^(?:[0-9a-f]+|[0-9A-F]+)$/
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/

/** Random signs go back and forth between small letters, capitals and digits; words, names, dates and ids hardly do. */
const looksRandom =
  (shortestHex: number) =>
  (value: string): boolean =>
    (value.match(PIECE) ?? []).some((piece) => {
      if (ULID.test(piece) || (HEX.test(piece) && piece.length < shortestHex)) return false
      const mixed = /[a-z]/.test(piece) && /[A-Z]/.test(piece)
      return (piece.match(CHANGE)?.length ?? 0) >= piece.length * (mixed ? 0.4 : 0.25)
    })

/** 32 random bytes are 43 signs, - and _ among them: judged whole, since in pieces one in 80 would pass for words. */
const looksLikeSignIn = (value: string): boolean => {
  if (looksRandom(Infinity)(value)) return true
  const signs = value.replace(/[-_]/g, "")
  const mixed = /[a-z]/.test(signs) && /[A-Z]/.test(signs)
  return /^[\w-]{43}$/.test(value) && mixed && (signs.match(CHANGE)?.length ?? 0) >= signs.length * 0.35
}

const VALUE_SIGN = "[A-Za-z0-9_.+/=-]"
const NO_PATH = String.raw`(?!~?\.{0,2}/[\w.@-]+/|sha\d+-)`
const VALUE = `${NO_PATH}(?=${VALUE_SIGN}{0,8191}[0-9])${VALUE_SIGN}{16,8192}(?!${VALUE_SIGN})`
const NOT_ABOUT_IT = "(?!_(?:ID|NAME|FILE|PATH|DIR|URL|URI|HASH|SHA|SHA256|LENGTH|TTL|PREFIX|VERSION)(?![A-Z0-9]))"
const SAYS_SECRET = "TOKEN|SECRET|PASSWORD|PASSPHRASE|API_?KEY|ACCESS_KEY|PRIVATE_KEY"
const IN_SMALL_LETTERS = "[Tt]oken|[Ss]ecret|[Pp]assword|[Pp]assphrase|(?:[Aa]pi|[Aa]ccess|[Pp]rivate)[_-]?[Kk]ey"
const IS = String.raw`(?:${QUOTE})?[ \t]*(?:=>|[:=])[ \t]*(?:\$?${QUOTE})?`
const named = (word: string): string =>
  String.raw`${startOf("A-Za-z0-9_")}(?=[A-Z0-9_]*(?:${word})${NOT_ABOUT_IT}(?![A-Z0-9]))[A-Z][A-Z0-9_]*`
const behind = (name: string, is = IS): RegExp => new RegExp(`((?:${name})${is})(${VALUE})`, "g")

const IN_A_PAIR = String.raw`(?:(?!${LINE_BREAK})[^\n;])`

/** How a cookie's value follows its name, also where a browser lists its cookies. */
const THEN_VALUE = String.raw`(?:=|${QUOTE},(?:[ \t]|${LINE_BREAK}){0,40}(?:${QUOTE})?value(?:${QUOTE})?[ \t]*:[ \t]*${QUOTE})`
const BESIDE_THE_WORD = String.raw`[Cc]ookie${IN_A_PAIR}{0,120}(?:;${IN_A_PAIR}{0,600}){0,20}`
/** Not where the id of a conversation follows, or a link to one. */
const NAMED_SESSION = String.raw`[Ss]ession${THEN_VALUE}(?!ses(?:sion)?_|[a-z]+:/)`
/** In code: `const session = "…"`. 43 signs are 32 random bytes; the id of a conversation is never that long. */
const SIGN_IN_IN_CODE = String.raw`((?<![\w.?&#-])[\w.-]{0,40}(?:[Ss]ession|SESSION|[Cc]ookie|COOKIE)${IS})([\w-]{43})(?!${VALUE_SIGN}|%)`
const GIVEN_TO_CURL = String.raw`\s-b[ \t]*(?:${QUOTE})?(?:[\w.-]{1,40}=[^\s;,"'\\]{0,600};[ \t]*){0,20}[\w.-]{2,40}=`

/** What only its place gives away, so it must look random too; a commit id or checksum in a cookie or behind a plain `…_KEY` stays. */
const BY_PLACE: readonly KeyShape[] = [
  { name: "jwt", re: prefixed(/eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{20,}/) },
  { name: "telegram-bot", re: /(?<![0-9])[0-9]{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g },
  {
    name: "authorization",
    re: behind("[Bb]earer|[Bb]asic", String.raw`[ \t]+`),
    valueGroup: 2,
    looksRight: looksRandom(32),
  },
  {
    name: "cookie",
    requires: /ookie|ession|\s-b/,
    re: new RegExp(
      String.raw`((?<![\w.?&#-])[\w.-]{2,40}${THEN_VALUE}(?<=${BESIDE_THE_WORD}|${NAMED_SESSION}|${GIVEN_TO_CURL}))(${NO_PATH}[^\s;,"'\\\x60<>(){}$]{16,8192})`,
      "g",
    ),
    valueGroup: 2,
    looksRight: looksLikeSignIn,
  },
  { name: "cookie", re: new RegExp(SIGN_IN_IN_CODE, "g"), valueGroup: 2, looksRight: looksLikeSignIn },
  { name: "named-secret", re: behind(named(SAYS_SECRET)), valueGroup: 2, looksRight: looksRandom(32) },
  { name: "named-secret", re: behind(IN_SMALL_LETTERS), valueGroup: 2, looksRight: looksRandom(32) },
  { name: "named-key", re: behind(named("KEY")), valueGroup: 2, looksRight: looksRandom(Infinity) },
]

const HIDDEN: readonly KeyShape[] = [...KEY_SHAPES, ...BY_PLACE, PACKED_ENV, BROKEN_KEY]
const HINT =
  /sk[-_]|xai-|AKIA|gh[pousr]_|github_pat_|xox|AIza|GOCSPX-|LS0tLS|DIRENV_DIFF|KEY|TOKEN|SECRET|PASS|[Kk]ey|[Tt]oken|[Ss]ecret|[Pp]ass|earer|asic|ookie|ession|COOKIE|SESSION|\s-b|eyJ|:AA/

/** The text with every key in it replaced by its kind. What goes into the index and what is printed runs through here. */
export function hideKeys(text: string): string {
  return HINT.test(text) ? replaceKeys(text, HIDDEN, (shape) => `«REDACTED:${shape.name}»`) : text
}

const hiding = new WeakSet<object>()

/** From here on no key leaves this process through the console or its two streams. */
export function hideKeysInOutput(): void {
  for (const stream of [process.stdout, process.stderr]) {
    if (hiding.has(stream.write)) continue
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean
    stream.write = ((chunk: unknown, ...rest: unknown[]) =>
      write(typeof chunk === "string" ? hideKeys(chunk) : chunk, ...rest)) as typeof stream.write
    hiding.add(stream.write)
  }
  for (const name of ["log", "info", "warn", "error", "debug"] as const) {
    if (hiding.has(console[name])) continue
    const print = console[name].bind(console)
    console[name] = (...parts: unknown[]) =>
      print(...parts.map((part) => hideKeys(typeof part === "string" ? part : inspect(part))))
    hiding.add(console[name])
  }
}
