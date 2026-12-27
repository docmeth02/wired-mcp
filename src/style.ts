import { WiredError } from "./errors.ts";

export type StyleKind =
  | "bold"
  | "italic"
  | "strike"
  | "code"
  | "color"
  | "link"
  | "quote"
  | "item"
  | "number"
  | "pre";

export interface StyleRange {
  kind: StyleKind;
  start: number;
  length: number;
  argument?: string;
  depth?: number;
}

export const STYLE_KINDS: ReadonlyArray<StyleKind> = [
  "bold",
  "italic",
  "strike",
  "code",
  "color",
  "link",
  "quote",
  "item",
  "number",
  "pre",
];

const COLORS: Record<string, true> = {
  black: true,
  "bright-black": true,
  red: true,
  "bright-red": true,
  green: true,
  "bright-green": true,
  yellow: true,
  "bright-yellow": true,
  blue: true,
  "bright-blue": true,
  magenta: true,
  "bright-magenta": true,
  cyan: true,
  "bright-cyan": true,
  white: true,
  "bright-white": true,
};

const BLOCK_KINDS = new Set<StyleKind>(["quote", "item", "number", "pre"]);
const WITHIN_LINE_KINDS = new Set<StyleKind>(["code", "link"]);
const MAX_STYLE_ATTRIBUTE_BYTES = 16384;

const HOST_CHAR = /^[A-Za-z0-9\-._]$/;
const URL_CHAR = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]$/;
const HEX_CHAR = /^[0-9A-Fa-f]$/;

/** Validate the restricted URL syntax from RFC 4 section 6.5. */
export function isValidLinkAddress(value: string): boolean {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes === 0 || bytes > 2048) return false;
  const schemeEnd = value.indexOf("://");
  if (schemeEnd <= 0) return false;
  const scheme = value.slice(0, schemeEnd);
  if (!["http", "https", "wired"].includes(scheme)) return false;
  const rest = value.slice(schemeEnd + 3);
  let authorityEnd = rest.length;
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] === "/" || rest[index] === "?" || rest[index] === "#") {
      authorityEnd = index;
      break;
    }
  }
  const authority = rest.slice(0, authorityEnd);
  const tail = rest.slice(authorityEnd);
  if (authority.length === 0) return false;

  let host = authority;
  let port = "";
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close <= 1) return false;
    host = authority.slice(0, close + 1);
    const after = authority.slice(close + 1);
    if (after && !after.startsWith(":")) return false;
    port = after.slice(1);
    const inside = host.slice(1, -1);
    if (!inside || ![...inside].every((char) => HEX_CHAR.test(char) || char === ":" || char === ".")) return false;
  } else {
    const colon = authority.indexOf(":");
    if (colon !== -1) {
      host = authority.slice(0, colon);
      port = authority.slice(colon + 1);
    }
    if (!host || ![...host].every((char) => HOST_CHAR.test(char))) return false;
  }
  if (Buffer.byteLength(host, "utf8") > 253) return false;
  if (port && !/^\d{1,5}$/.test(port)) return false;
  if (tail && !["/", "?", "#"].includes(tail[0])) return false;

  for (let index = 0; index < tail.length; index++) {
    const char = tail[index];
    if (char === "%") {
      if (!HEX_CHAR.test(tail[index + 1] ?? "") || !HEX_CHAR.test(tail[index + 2] ?? "")) return false;
      index += 2;
    } else if (!URL_CHAR.test(char)) {
      return false;
    }
  }
  return true;
}

function parseStyleToken(token: string): StyleRange | undefined {
  const firstColon = token.indexOf(":");
  if (firstColon <= 0) return undefined;
  const secondColon = token.indexOf(":", firstColon + 1);
  const kind = token.slice(0, firstColon) as StyleKind;
  if (!STYLE_KINDS.includes(kind)) return undefined;
  const rangePart = secondColon === -1 ? token.slice(firstColon + 1) : token.slice(firstColon + 1, secondColon);
  const argument = secondColon === -1 ? undefined : token.slice(secondColon + 1);
  if (argument === "") return undefined;
  let depth: number | undefined;
  switch (kind) {
    case "color":
      if (!argument || !COLORS[argument]) return undefined;
      break;
    case "link":
      if (!argument || !isValidLinkAddress(argument)) return undefined;
      break;
    case "item":
    case "number":
      if (argument === undefined) depth = 1;
      else if (/^[1-4]$/.test(argument)) depth = Number(argument);
      else return undefined;
      break;
    default:
      if (argument !== undefined) return undefined;
  }
  const rangeParts = rangePart.split(",");
  if (rangeParts.length !== 2) return undefined;
  if (!rangeParts.every((part) => /^\d{1,7}$/.test(part))) return undefined;
  const start = Number(rangeParts[0]);
  const length = Number(rangeParts[1]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length <= 0) return undefined;
  return {
    kind,
    start,
    length,
    ...(argument !== undefined ? { argument } : {}),
    ...(depth !== undefined ? { depth } : {}),
  };
}

export function isBlockStyle(kind: StyleKind): boolean {
  return BLOCK_KINDS.has(kind);
}

/** Parse and validate against the text like a receiving client (invalid ranges are ignored). */
export function parseStyleRanges(text: string, raw: string | undefined): StyleRange[] {
  if (!raw) return [];
  if (Buffer.byteLength(raw, "utf8") > MAX_STYLE_ATTRIBUTE_BYTES) return [];
  const bytes = Buffer.from(text, "utf8");
  const parsed: StyleRange[] = [];
  for (const token of raw.split(" ")) {
    if (!token) continue;
    const range = parseStyleToken(token);
    if (range) parsed.push(range);
  }
  const sorted = parsed
    .map((range, index) => ({ range, index }))
    .sort((a, b) => a.range.start - b.range.start || a.index - b.index)
    .map((entry) => entry.range);

  const valid: StyleRange[] = [];
  for (const range of sorted) {
    const start = range.start;
    const end = start + range.length;
    if (end > bytes.length) continue;
    if (start < bytes.length && (bytes[start] & 0xc0) === 0x80) continue;
    if (end < bytes.length && (bytes[end] & 0xc0) === 0x80) continue;
    if (BLOCK_KINDS.has(range.kind)) {
      const startsLine = start === 0 || bytes[start - 1] === 0x0a;
      const endsLine = end === bytes.length || bytes[end] === 0x0a;
      if (!startsLine || !endsLine) continue;
    }
    if (WITHIN_LINE_KINDS.has(range.kind)) {
      if (bytes.subarray(start, end).includes(0x0a)) continue;
    }
    if (valid.some((other) => conflicts(range, other))) continue;
    valid.push(range);
  }
  return valid;
}

function styleSlot(kind: StyleKind): string {
  if (kind === "item" || kind === "number") return "item";
  return kind;
}

function rangesOverlap(a: StyleRange, b: StyleRange): boolean {
  return a.start < b.start + b.length && b.start < a.start + a.length;
}

function conflicts(a: StyleRange, b: StyleRange): boolean {
  if (!rangesOverlap(a, b)) return false;
  const slotA = styleSlot(a.kind);
  const slotB = styleSlot(b.kind);
  if (slotA === slotB) return true;
  if (slotA === "pre" || slotB === "pre") return true;
  const code = slotA === "code" || slotB === "code";
  if (code) return !(slotA === "link" || slotB === "link" || isBlockStyle(a.kind) || isBlockStyle(b.kind));
  if (isBlockStyle(a.kind) && isBlockStyle(b.kind)) {
    const aContainsB = a.start <= b.start && a.start + a.length >= b.start + b.length;
    const bContainsA = b.start <= a.start && b.start + b.length >= a.start + a.length;
    return !aContainsB && !bContainsA;
  }
  return false;
}

/** Parse a raw style attribute for outgoing commands, raising the protocol's content-refused error. */
export function validateOutgoingStyle(text: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (raw.length === 0) return raw;
  if (Buffer.byteLength(raw, "utf8") > MAX_STYLE_ATTRIBUTE_BYTES) {
    throw new WiredError("INVALID_ARGUMENT", "style attribute exceeds 16384 bytes");
  }
  const bytes = Buffer.from(text, "utf8");
  const seen = new Set<string>();
  for (const token of raw.split(" ")) {
    if (!token) continue;
    const range = parseStyleToken(token);
    if (!range) throw new WiredError("INVALID_ARGUMENT", `Invalid style range: ${token}`);
    const end = range.start + range.length;
    if (end > bytes.length) throw new WiredError("INVALID_ARGUMENT", `Style range exceeds text: ${token}`);
    if (range.start < bytes.length && (bytes[range.start] & 0xc0) === 0x80) {
      throw new WiredError("INVALID_ARGUMENT", `Style range starts inside a UTF-8 sequence: ${token}`);
    }
    if (end < bytes.length && (bytes[end] & 0xc0) === 0x80) {
      throw new WiredError("INVALID_ARGUMENT", `Style range ends inside a UTF-8 sequence: ${token}`);
    }
    if (isBlockStyle(range.kind)) {
      if (!(range.start === 0 || bytes[range.start - 1] === 0x0a) || !(end === bytes.length || bytes[end] === 0x0a)) {
        throw new WiredError("INVALID_ARGUMENT", `Block style must cover whole lines: ${token}`);
      }
    }
    if (WITHIN_LINE_KINDS.has(range.kind) && bytes.subarray(range.start, end).includes(0x0a)) {
      throw new WiredError("INVALID_ARGUMENT", `Style must stay within a line: ${token}`);
    }
    if (!seen.has(`${range.start}:${range.length}:${styleSlot(range.kind)}`)) {
      seen.add(`${range.start}:${range.length}:${styleSlot(range.kind)}`);
    }
  }
  // Server performs the authoritative overlap/fallback-length validation; keep successful parsed order check.
  const parsed = raw.split(" ").filter(Boolean).map(parseStyleToken);
  const starts = parsed.map((item) => item?.start ?? 0);
  for (let index = 1; index < starts.length; index++) {
    if (starts[index] < starts[index - 1]) {
      throw new WiredError("INVALID_ARGUMENT", "style ranges must be sorted by start");
    }
  }
  return raw;
}

export function styleToObject(range: StyleRange): Record<string, unknown> {
  return {
    kind: range.kind,
    start: range.start,
    length: range.length,
    ...(range.argument !== undefined ? { argument: range.argument } : {}),
    ...(range.depth !== undefined ? { depth: range.depth } : {}),
  };
}
