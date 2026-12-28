import {
  attrBoolean,
  attrId64,
  attrNumber,
  parseAttributes,
} from "./attributes.ts";
import type {
  AccessGrant,
  AgreementParameters,
  ApplicationInfo,
  BanInfo,
  BoardInfo,
  ConnectInfo,
  EntryInfo,
  InvitationCodeInfo,
  MarkerInfo,
  MonitorTransfer,
  MonitorUser,
  NewFileInfo,
  PictureInfo,
  PictureReady,
  ProfileInfo,
  ProfileLink,
  ReactionSummary,
  ServerEventInfo,
  SettingInfo,
  StoredPageInfo,
  WireAgreement,
} from "./types.ts";
import { parseStyleRanges } from "./style.ts";
import { WiredError } from "./errors.ts";
import { numField } from "./encoding.ts";

/** Capabilities implemented by this client for Wired 2.1 (RFC 4, appendix A.4). */
export const OFFERED_CAPABILITIES: Readonly<Record<string, number>> = {
  account: 2,
  page: 1,
  rights: 1,
  transfers: 1,
  entries: 1,
  style: 1,
  boards: 1,
  change: 2,
  profile: 1,
  files: 1,
  pictures: 1,
  settings: 1,
  monitor: 1,
  events: 1,
};

export const EXTENSION_OFFER = `x1 draft=1 ${Object.entries(OFFERED_CAPABILITIES)
  .map(([name, version]) => `${name}=${version}`)
  .join(" ")}`;

const CAPABILITY_NEEDS: Record<string, string> = {
  style: "entries",
  boards: "entries",
  change: "entries",
  pictures: "entries",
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
  const picturesRaw = attributes.values.pictures;
  if (picturesRaw !== undefined && picturesRaw !== "") {
    const pictures = parsePicturesAttribute(picturesRaw);
    if (pictures.length > 0) entry.pictures = pictures;
  }
  const reactionsRaw = attributes.values.reactions;
  if (reactionsRaw !== undefined && reactionsRaw !== "") {
    const reactions = parseReactionSummary(reactionsRaw);
    if (reactions.length > 0) entry.reactions = reactions;
  }
  return entry;
}

export function parsePicturesAttribute(raw: string | undefined): PictureInfo[] {
  if (!raw) return [];
  const result: PictureInfo[] = [];
  for (const row of raw.split("\x1d")) {
    if (!row) continue;
    const fields = row.split("\x1e");
    const id = fields[0];
    if (!id || !/^[1-9]\d{0,18}$/.test(id)) continue;
    const picture: PictureInfo = { id };
    if (fields[1] !== undefined && fields[1] !== "") picture.type = fields[1];
    if (fields[2] !== undefined && /^\d+$/.test(fields[2])) picture.size = Number(fields[2]);
    if (fields[3] !== undefined) picture.name = fields[3];
    if (fields[4] !== undefined) picture.path = fields[4];
    if (fields[5] !== undefined && /^\d+$/.test(fields[5])) picture.width = Number(fields[5]);
    if (fields[6] !== undefined && /^\d+$/.test(fields[6])) picture.height = Number(fields[6]);
    result.push(picture);
  }
  return result;
}

export function parseReactionSummary(raw: string | undefined): ReactionSummary[] {
  if (!raw) return [];
  const result: ReactionSummary[] = [];
  for (const token of raw.split(" ")) {
    if (!token) continue;
    const parts = token.split(":");
    if (parts.length < 2) continue;
    const emoji = parts[0] ?? "";
    const countRaw = parts[1] ?? "";
    if (!emoji || !/^\d+$/.test(countRaw)) continue;
    const count = Number(countRaw);
    if (!Number.isFinite(count) || count <= 0) continue;
    const own = parts[2] === "1";
    result.push({ emoji, count, ...(own ? { own: true } : {}) });
  }
  return result;
}

export function parseConnect(args: string[]): ConnectInfo | undefined {
  const time = args[0];
  const nick = args[1];
  const login = args[2];
  if (time === undefined || nick === undefined || login === undefined) return undefined;
  const attributes = parseAttributes(args, 3);
  const member = attrBoolean(attributes, "member");
  return { time, nick, login, ...(member !== undefined ? { member } : {}) };
}

export function parseApplication(args: string[]): ApplicationInfo | undefined {
  const login = args[0];
  const date = args[1];
  const text = args[2];
  if (login === undefined || date === undefined || text === undefined) return undefined;
  const attributes = parseAttributes(args, 3);
  const ip = attributes.values.ip;
  return { login, date, text, ...(ip !== undefined ? { ip } : {}) };
}

export function parseProfile(args: string[]): ProfileInfo | undefined {
  const login = args[0];
  if (login === undefined) return undefined;
  const attributes = parseAttributes(args, 1);
  const text = attributes.values.text;
  const style = attributes.values.style;
  const profile: ProfileInfo = { login };
  if (text !== undefined) profile.text = text;
  if (style !== undefined && style !== "") {
    profile.style = style;
    if (text !== undefined) {
      const ranges = parseStyleRanges(text, style);
      if (ranges.length > 0) profile.style_ranges = ranges;
    }
  }
  const image = attributes.values.image;
  if (image !== undefined && image !== "") {
    profile.image_base64 = image;
    profile.image_bytes = Buffer.from(image, "base64").length;
  }
  const linksRaw = attributes.values.links;
  if (linksRaw !== undefined && linksRaw !== "") {
    const links: ProfileLink[] = [];
    for (const row of linksRaw.split("\x1d")) {
      if (!row) continue;
      const fields = row.split("\x1e");
      const name = fields[0] ?? "";
      const address = fields[1] ?? "";
      if (name && address) links.push({ name, address });
    }
    if (links.length > 0) profile.links = links;
  }
  if (attributes.values.since !== undefined) profile.since = attributes.values.since;
  if (attributes.values.seen !== undefined) profile.seen = attributes.values.seen;
  const hidden = attrBoolean(attributes, "hidden");
  if (hidden !== undefined) profile.hidden = hidden;
  return profile;
}

export function parsePictureReady(args: string[]): PictureReady | undefined {
  const picture = args[0];
  const hash = args[1];
  if (!picture || !/^[1-9]\d{0,18}$/.test(picture) || !hash) return undefined;
  const attributes = parseAttributes(args, 2);
  const ready: PictureReady = { picture, hash };
  if (attributes.values.type !== undefined) ready.type = attributes.values.type;
  const size = attrNumber(attributes, "size");
  if (size !== undefined) ready.size = size;
  if (attributes.values.name !== undefined) ready.name = attributes.values.name;
  const width = attrNumber(attributes, "width");
  if (width !== undefined) ready.width = width;
  const height = attrNumber(attributes, "height");
  if (height !== undefined) ready.height = height;
  return ready;
}

export function parsePictureReceived(args: string[]): {
  picture: string;
  code: number;
  type?: string;
  width?: number;
  height?: number;
} | undefined {
  const picture = args[0];
  const codeRaw = args[1] ?? "";
  if (!picture || !/^[1-9]\d{0,18}$/.test(picture) || !/^\d+$/.test(codeRaw)) return undefined;
  const attributes = parseAttributes(args, 2);
  const width = attrNumber(attributes, "width");
  const height = attrNumber(attributes, "height");
  return {
    picture,
    code: Number(codeRaw),
    ...(attributes.values.type !== undefined ? { type: attributes.values.type } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

export function parseNewFile(args: string[]): NewFileInfo | undefined {
  const path = args[0] ?? "";
  const type = Number(args[1] ?? "");
  const size = Number(args[2] ?? "");
  if (!path || !Number.isFinite(type)) return undefined;
  const attributes = parseAttributes(args, 5);
  const id = attrId64(attributes, "id");
  const found = attributes.values.found;
  if (id === undefined || found === undefined) return undefined;
  return {
    path,
    type,
    typeName: "",
    size: Number.isFinite(size) ? size : 0,
    created: args[3] ?? "",
    modified: args[4] ?? "",
    id,
    found,
  };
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

export function parseSetting(args: string[]): SettingInfo | undefined {
  const name = args[0];
  if (!name) return undefined;
  const value = args[1] ?? "";
  const attributes = parseAttributes(args, 2);
  const setting: SettingInfo = { name, value };
  if (attributes.values.default !== undefined) setting.default = attributes.values.default;
  const fixed = attrBoolean(attributes, "fixed");
  if (fixed !== undefined) setting.fixed = fixed;
  return setting;
}

export function parseMonitorUser(args: string[]): MonitorUser | undefined {
  const uid = numField(args[0], -1);
  if (!Number.isFinite(uid) || uid < 0) return undefined;
  if (args.length >= 4) {
    return {
      uid,
      login_time: args[1] ?? "",
      active: args[2] ?? "",
      version: args[3] ?? "",
      transfers: [],
    };
  }
  return {
    uid,
    login_time: "",
    active: args[1] ?? "",
    version: args[2] ?? "",
    transfers: [],
  };
}

export function parseMonitorTransfer(args: string[]): MonitorTransfer | undefined {
  const uid = numField(args[0], -1);
  if (!Number.isFinite(uid) || uid < 0) return undefined;
  const upload = args[1] === "1" || args[1]?.toLowerCase() === "true";
  const path = args[2] ?? "";
  const size = Number(args[3] ?? "0");
  const attributes = parseAttributes(args, 4);
  const transfer: MonitorTransfer = {
    uid,
    upload,
    path,
    size: Number.isFinite(size) ? size : 0,
    state: attributes.values.state ?? "",
  };
  const position = attrNumber(attributes, "position");
  if (position !== undefined) transfer.position = position;
  const transferred = attrNumber(attributes, "transferred");
  if (transferred !== undefined) transfer.transferred = transferred;
  const speed = attrNumber(attributes, "speed");
  if (speed !== undefined) transfer.speed = speed;
  return transfer;
}

export function parseBan(args: string[]): BanInfo | undefined {
  const id = args[0];
  if (!id || !/^[1-9]\d{0,18}$/.test(id)) return undefined;
  const attributes = parseAttributes(args, 3);
  const ban: BanInfo = { id, time: args[1] ?? "", until: args[2] ?? "" };
  if (attributes.values.user !== undefined) ban.user = attributes.values.user;
  if (attributes.values["user-nick"] !== undefined) ban.user_nick = attributes.values["user-nick"];
  const member = attrBoolean(attributes, "member");
  if (member !== undefined) ban.member = member;
  if (attributes.values.nick !== undefined) ban.nick = attributes.values.nick;
  if (attributes.values.login !== undefined) ban.login = attributes.values.login;
  if (attributes.values.reason !== undefined) ban.reason = attributes.values.reason;
  if (attributes.values.ip !== undefined) ban.ip = attributes.values.ip;
  return ban;
}

export function parseServerEvent(args: string[]): ServerEventInfo | undefined {
  const id = args[0];
  if (!id || !/^(0|[1-9]\d{0,18})$/.test(id)) return undefined;
  const attributes = parseAttributes(args, 3);
  return {
    id,
    time: args[1] ?? "",
    event: args[2] ?? "",
    attributes: { ...attributes.values },
  };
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
