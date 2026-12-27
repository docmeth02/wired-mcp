import {
  attrBoolean,
  attrId64,
  attrNumber,
  parseAttributes,
} from "./attributes.ts";
import type {
  AccessGrant,
  AgreementParameters,
  BoardInfo,
  EntryInfo,
  InvitationCodeInfo,
  MarkerInfo,
  StoredPageInfo,
  WireAgreement,
} from "./types.ts";
import { parseStyleRanges } from "./style.ts";
import { WiredError } from "./errors.ts";

/** Capabilities implemented by this client for Wired 2.1 (RFC 4, appendix A.4). */
export const OFFERED_CAPABILITIES: Readonly<Record<string, number>> = {
  account: 1,
  page: 1,
  rights: 1,
  transfers: 1,
  entries: 1,
  style: 1,
  boards: 1,
  change: 1,
};

export const EXTENSION_OFFER = `x1 draft=1 ${Object.entries(OFFERED_CAPABILITIES)
  .map(([name, version]) => `${name}=${version}`)
  .join(" ")}`;

const CAPABILITY_NEEDS: Record<string, string> = {
  style: "entries",
  boards: "entries",
  change: "entries",
};

const LIMIT_PARAMETERS = new Set([
  "command",
  "text",
  "history",
  "latest",
  "edit",
  "lines",
  "styles",
  "picture-size",
  "image-size",
  "reactions",
  "pictures",
]);

function parseParameters(raw: string): AgreementParameters {
  const values: Record<string, string> = {};
  for (const item of raw.split(/\s+/)) {
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    const key = item.slice(0, eq);
    if (values[key] !== undefined) continue;
    values[key] = item.slice(eq + 1);
  }
  const textRaw = Number(values.text);
  const text = Number.isFinite(textRaw) ? Math.min(1048576, Math.max(65536, Math.trunc(textRaw))) : 65536;
  const commandRaw = Number(values.command);
  const command = Number.isFinite(commandRaw) ? Math.max(262144, Math.trunc(commandRaw)) : 262144;
  const parameters: AgreementParameters = {
    protocol: values.protocol || "1.2",
    command,
    text,
  };
  if (values.register !== undefined) parameters.register = values.register;
  if (values.store !== undefined) parameters.store = values.store;
  if (values.time !== undefined) parameters.time = values.time;
  for (const key of LIMIT_PARAMETERS) {
    if (key === "text" || key === "command" || key === "store" || key === "time") continue;
    const value = values[key];
    if (value !== undefined && /^\d+$/.test(value)) parameters[key] = Number(value);
  }
  return parameters;
}

/** Validate a 210 answer against our draft-1 x1 offer. Throws if the server follows another draft. */
export function parseAgreement(args: string[]): WireAgreement {
  const extension = args[0] ?? "";
  const tokens = extension.split(/\s+/).filter((token) => token.length > 0);
  if (tokens[0] !== "x1" || tokens[1] !== "draft=1") {
    throw new WiredError(
      "PROTOCOL_ERROR",
      `Server answered an incompatible Wired 1.2 framework/draft: ${extension.slice(0, 120)}`,
    );
  }
  for (const token of tokens.slice(2)) {
    if (token === "draft" || token.startsWith("draft=")) {
      throw new WiredError("PROTOCOL_ERROR", `Server repeated or changed the draft mark: ${token}`);
    }
  }
  const listed: Record<string, number> = {};
  const seen = new Set<string>();
  for (const token of tokens.slice(2)) {
    const eq = token.indexOf("=");
    if (eq <= 0) continue;
    const name = token.slice(0, eq);
    const rawVersion = token.slice(eq + 1);
    if (!/^[a-z0-9-]+$/.test(name) || !/^\d+$/.test(rawVersion)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    const version = Number(rawVersion);
    if (!Number.isFinite(version) || version < 1) continue;
    if (!(name in OFFERED_CAPABILITIES)) continue;
    if (version > OFFERED_CAPABILITIES[name]) continue;
    listed[name] = version;
  }
  const granted: Record<string, number> = {};
  for (const [name, version] of Object.entries(listed)) {
    if (CAPABILITY_NEEDS[name] && !(CAPABILITY_NEEDS[name] in listed)) continue;
    granted[name] = version;
  }
  return {
    framework: "x1",
    draft: "1",
    capabilities: granted,
    parameters: parseParameters(args.slice(1).join(" ")),
  };
}

const CONVERSATION_PATTERN = /^(c[1-9]\d{0,9}|b[1-9]\d{0,18}|t[1-9]\d{0,18})$/;

export function normalizeConversationRef(input: string): string {
  const value = input.trim();
  if (!CONVERSATION_PATTERN.test(value)) {
    throw new WiredError("INVALID_ARGUMENT", `Invalid conversation reference: ${input}`);
  }
  return value;
}

export function isConversationRef(value: string): boolean {
  return CONVERSATION_PATTERN.test(value);
}

export function normalizeId64Input(input: string | number, what: string): string {
  const value = typeof input === "number" ? String(Math.trunc(input)) : input.trim();
  if (!/^[1-9]\d{0,18}$/.test(value)) {
    throw new WiredError("INVALID_ARGUMENT", `${what} must be a positive 64-bit decimal number`);
  }
  return value;
}

function parseEntryFields(fields: string[], offset: number): EntryInfo | undefined {
  const conversation = fields[offset] ?? "";
  const id = fields[offset + 1];
  if (!isConversationRef(conversation) || !id || !/^[1-9]\d{0,18}$/.test(id)) return undefined;
  const text = fields[offset + 6] ?? "";
  const attributes = parseAttributes(fields, offset + 7);
  const styleRaw = attributes.values.style;
  const styleRanges = styleRaw ? parseStyleRanges(text, styleRaw) : [];
  const entry: EntryInfo = {
    conversation,
    id,
    type: fields[offset + 2] ?? "",
    time: fields[offset + 3] ?? "",
    nick: fields[offset + 4] ?? "",
    login: fields[offset + 5] ?? "",
    text,
  };
  const member = attrBoolean(attributes, "member");
  if (member !== undefined) entry.member = member;
  if (styleRaw !== undefined && styleRaw !== "") entry.style = styleRaw;
  if (styleRanges.length > 0) entry.style_ranges = styleRanges;
  const reply = attrId64(attributes, "reply");
  if (reply !== undefined) entry.reply = reply;
  const title = attributes.values.title;
  if (title !== undefined) entry.title = title;
  const edited = attributes.values.edited;
  if (edited !== undefined) entry.edited = edited;
  if (attrBoolean(attributes, "deleted") === true) entry.deleted = true;
  const replies = attrNumber(attributes, "replies");
  if (replies !== undefined) entry.replies = replies;
  const last = attrId64(attributes, "last");
  if (last !== undefined) entry.last = last;
  const lastNick = attributes.values["last-nick"];
  if (lastNick !== undefined) entry.last_nick = lastNick;
  const lastTime = attributes.values["last-time"];
  if (lastTime !== undefined) entry.last_time = lastTime;
  const unread = attrNumber(attributes, "unread");
  if (unread !== undefined) entry.unread = unread;
  const board = attrId64(attributes, "board");
  if (board !== undefined) entry.board = board;
  return entry;
}

export function parseEntryMessage(args: string[]): EntryInfo | undefined {
  return parseEntryFields(args, 0);
}

export function parseConversationAdvance(args: string[], idIndex = 1): { conversation: string; id: string; rest: string[] } {
  const conversation = args[idIndex - 1] ?? "";
  const id = args[idIndex] ?? "";
  if (!isConversationRef(conversation) || !/^(0|[1-9]\d{0,18})$/.test(id)) {
    throw new WiredError("PROTOCOL_ERROR", "Malformed conversation/id message from server");
  }
  return { conversation, id, rest: args.slice(idIndex + 1) };
}

export function parseMarker(args: string[]): MarkerInfo {
  const conversation = args[0] ?? "";
  const id = args[1] ?? "";
  const unread = attrNumber(parseAttributes(args, 2), "unread") ?? Number(args[2]);
  if (!isConversationRef(conversation) || !/^(0|[1-9]\d{0,18})$/.test(id) || !Number.isFinite(unread)) {
    throw new WiredError("PROTOCOL_ERROR", "Malformed read marker from server");
  }
  return { conversation, id, unread };
}

export function parseEntryRemoved(args: string[]): {
  conversation: string;
  id: string;
  replies?: number;
  last?: string;
} {
  const conversation = args[0] ?? "";
  const id = args[1] ?? "";
  if (!isConversationRef(conversation) || !/^[1-9]\d{0,18}$/.test(id)) {
    throw new WiredError("PROTOCOL_ERROR", "Malformed removed-entry message from server");
  }
  const attributes = parseAttributes(args, 2);
  const replies = attrNumber(attributes, "replies");
  const last = attrId64(attributes, "last");
  return { conversation, id, ...(replies !== undefined ? { replies } : {}), ...(last !== undefined ? { last } : {}) };
}

export function parseAccessAttribute(raw: string | undefined): AccessGrant[] | undefined {
  if (raw === undefined) return undefined;
  const grants: AccessGrant[] = [];
  for (const item of raw.split("\x1d")) {
    if (!item) continue;
    const parts = item.split("\x1e");
    if (parts.length < 5) continue;
    const kind = parts[0];
    if (kind !== "user" && kind !== "group") continue;
    const parseSetting = (value: string | undefined): boolean | null | undefined => {
      if (value === "") return null;
      if (value === "1") return true;
      if (value === "0") return false;
      return undefined;
    };
    const read = parseSetting(parts[2]);
    const topics = parseSetting(parts[3]);
    const replies = parseSetting(parts[4]);
    if (read === undefined || topics === undefined || replies === undefined) continue;
    grants.push({ kind, name: parts[1] ?? "", read, topics, replies });
  }
  return grants;
}

export function encodeAccessGrants(grants: Array<{ kind: "user" | "group"; name: string; read?: boolean | null; topics?: boolean | null; replies?: boolean | null }>): string {
  const rows: string[] = [];
  for (const grant of grants) {
    if (grant.kind !== "user" && grant.kind !== "group") {
      throw new WiredError("INVALID_ARGUMENT", `Access kind must be user or group: ${String(grant.kind)}`);
    }
    if (typeof grant.name !== "string" || grant.name.includes("\x1c") || grant.name.includes("\x1d") || grant.name.includes("\x1e") || grant.name.includes("\x04")) {
      throw new WiredError("INVALID_ARGUMENT", "Invalid account/group name in access grant");
    }
    const setting = (value: boolean | null | undefined): string => {
      if (value === true) return "1";
      if (value === false) return "0";
      return "";
    };
    rows.push([grant.kind, grant.name, setting(grant.read), setting(grant.topics), setting(grant.replies)].join("\x1e"));
  }
  return rows.join("\x1d");
}

export function parseBoardMessage(args: string[]): BoardInfo | undefined {
  const id = args[0];
  if (!id || !/^[1-9]\d{0,18}$/.test(id)) return undefined;
  const name = args[1] ?? "";
  const attributes = parseAttributes(args, 2);
  const board: BoardInfo = { id, name };
  if (attributes.values.about !== undefined) board.about = attributes.values.about;
  const bulletin = attrBoolean(attributes, "bulletin");
  if (bulletin !== undefined) board.bulletin = bulletin;
  const news = attrBoolean(attributes, "news");
  if (news !== undefined) board.news = news;
  const isPublic = attrBoolean(attributes, "public");
  if (isPublic !== undefined) board.public = isPublic;
  const write = attrBoolean(attributes, "write");
  if (write !== undefined) board.write = write;
  const answer = attrBoolean(attributes, "answer");
  if (answer !== undefined) board.answer = answer;
  const position = attrNumber(attributes, "position");
  if (position !== undefined) board.position = position;
  const topics = attrNumber(attributes, "topics");
  if (topics !== undefined) board.topics = topics;
  const last = attrId64(attributes, "last");
  if (last !== undefined) board.last = last;
  const unread = attrNumber(attributes, "unread");
  if (unread !== undefined) board.unread = unread;
  const closed = attrBoolean(attributes, "closed");
  if (closed !== undefined) board.closed = closed;
  const access = parseAccessAttribute(attributes.values.access);
  if (access !== undefined) board.access = access;
  return board;
}

export function parseInvitationCode(args: string[]): InvitationCodeInfo | undefined {
  const id = args[0];
  if (!id || !/^[1-9]\d{0,18}$/.test(id)) return undefined;
  const attributes = parseAttributes(args, 4);
  const code: InvitationCodeInfo = {
    id,
    creator: args[1] ?? "",
    created: args[2] ?? "",
    expires: args[3] ?? "",
  };
  if (attributes.values.note !== undefined) code.note = attributes.values.note;
  if (attributes.values.code !== undefined) code.code = attributes.values.code;
  return code;
}

export function parseStoredPage(args: string[]): StoredPageInfo | undefined {
  const id = args[0];
  if (!id || !/^[1-9]\d{0,18}$/.test(id)) return undefined;
  const attributes = parseAttributes(args, 5);
  const page: StoredPageInfo = {
    id,
    time: args[1] ?? "",
    nick: args[2] ?? "",
    login: args[3] ?? "",
    message: args[4] ?? "",
  };
  const member = attrBoolean(attributes, "member");
  if (member !== undefined) page.member = member;
  return page;
}
