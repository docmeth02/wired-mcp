#!/usr/bin/env bun
/**
 * Live end-to-end test for wired-mcp against a real Wired server.
 *
 * Usage:
 *   bun run test:e2e
 *   WIRED_ENV_FILE=.env2 bun run test:e2e
 *
 * Requires an account with file, account, topic and kick privileges. The test creates a temporary
 * group, user, private chats and remote folder under unique names and removes them in cleanup.
 * It never bans, broadcasts, posts news or changes public-chat topics.
 * BAN must be tested separately on a disposable server because the server bans by client IP.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const suffix = `${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const accountName = `mcp-e2e-${suffix}`;
const groupName = `mcp-e2eg-${suffix}`;
const remoteDir = `/mcp-e2e-${suffix}`;
const password1 = `e2e-pw1-${suffix}`;
const password2 = `e2e-pw2-${suffix}`;
const initialNick = `e2e-${suffix}`;
const newNick = `e2e-n-${suffix}`;
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1Z0AAAAASUVORK5CYII=";

interface ToolError {
  error?: {
    code?: string | number;
    message?: string;
    server_code?: number;
  };
}

interface StatusResult {
  connection: {
    state: string;
    auto_reconnect: boolean;
    last_error?: { code?: string | number; message?: string } | null;
  };
  server?: { protocolVersion?: string };
  self: { id: number; nick: string; status: string; icon: number; login: string };
  privileges: Record<string, boolean | number>;
  users: Array<{ id: number }>;
  events: { latest_cursor: number };
}

interface PingResult {
  pong?: boolean;
  rtt_ms?: number;
}

interface BannerResult {
  present?: boolean;
}

interface PrivilegesResult {
  privileges?: { download?: boolean };
}

interface InfoResult {
  login?: string;
  nick?: string;
  status?: string;
  icon?: number;
  hasImage?: boolean;
}

interface StatResult {
  typeName: string;
  size: number;
  comment?: string;
  checksum?: string;
}

interface ListResult {
  entries: Array<{ path: string }>;
}

interface UploadResult {
  size: number;
  checksum: string;
  checksum_verified: boolean;
  resumed_from: number;
}

interface DownloadResult {
  size: number;
  checksum_verified: boolean;
  resumed_from: number;
  bytes_received: number;
}

interface AccountGroupResult {
  privileges: Record<string, boolean | number>;
}

interface AccountUserResult {
  group: string;
  password_set: boolean;
  privileges: Record<string, boolean | number>;
}

interface UserListResult {
  users: string[];
}

interface GroupListResult {
  groups: string[];
}

interface ProfileResult {
  updated: string[];
}

interface E2eEvent {
  type: string;
  [key: string]: unknown;
  state?: string;
  chat?: number;
  user?: number;
  victim?: number;
  killer?: number;
  message?: string;
  topic?: string;
}

interface EventsResult {
  events: E2eEvent[];
  latest_cursor?: number;
}

interface RoomResult {
  chat_id: number;
  joined?: boolean;
  accepted?: boolean;
  topic?: string | null;
}

interface WhoResult {
  topic?: string | null;
  members: Array<{ id: number }>;
}

interface CallOptions {
  allowError?: boolean;
}

interface RawToolResult {
  content: CallToolResult["content"];
  isError?: boolean;
}

interface Rpc {
  label: string;
  raw(name: string, args?: Record<string, unknown>): Promise<RawToolResult>;
  call<T = Record<string, unknown>>(
    name: string,
    args?: Record<string, unknown>,
    options?: CallOptions,
  ): Promise<T>;
  close(): Promise<void>;
}

let checks = 0;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
  checks++;
}

function step(name: string): void {
  process.stdout.write(`[e2e] ${name}\n`);
}

function sleep(ms: number): Promise<void> {
  return Bun.sleep(ms);
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Parses JSON returned by this repository's own MCP tools. Invalid payloads fail later assertions. */
function parseResult<T>(result: RawToolResult): T {
  const block = result.content.find((entry) => entry.type === "text");
  if (!block || block.type !== "text") return JSON.parse("null") as T;
  try {
    return JSON.parse(block.text) as T;
  } catch {
    return block.text as T;
  }
}

async function connectRpc(label: string, extraEnv: Record<string, string>): Promise<Rpc> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) childEnv[key] = value;
  }
  Object.assign(childEnv, extraEnv);
  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", "src/main.ts"],
    cwd: REPO,
    env: childEnv,
    stderr: "inherit",
  });
  const client = new Client({ name: `wired-mcp-${label}`, version: "1.0.0" });
  await client.connect(transport);

  const raw = async (name: string, args: Record<string, unknown> = {}): Promise<RawToolResult> => {
    const result = await client.callTool({ name, arguments: args });
    const candidate = result as { content?: CallToolResult["content"]; isError?: boolean };
    if (!Array.isArray(candidate.content)) throw new Error(`${label} ${name} returned no content`);
    return { content: candidate.content, isError: candidate.isError };
  };
  const call = async <T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
    options?: CallOptions,
  ): Promise<T> => {
    const result = await raw(name, args);
    const data = parseResult<unknown>(result);
    if (result.isError && !options?.allowError) {
      throw new Error(`${label} ${name} failed: ${JSON.stringify(data)}`);
    }
    if (!result.isError && options?.allowError) {
      throw new Error(`${label} ${name} unexpectedly succeeded: ${JSON.stringify(data)}`);
    }
    return data as T;
  };

  return {
    label,
    raw,
    call,
    close: async () => {
      try {
        await client.close();
      } catch {
        // Best-effort shutdown.
      }
    },
  };
}

async function waitForEvent(
  rpc: Rpc,
  predicate: (event: E2eEvent) => boolean,
  description: string,
  timeoutMs = 4000,
): Promise<E2eEvent> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await rpc.call<EventsResult>("wired_events", { since: 0, limit: 500, wait_ms: 0 });
    const found = result.events.find(predicate);
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`${rpc.label}: timed out waiting for event: ${description}`);
}

async function waitUntil<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  description: string,
  timeoutMs = 4000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) return last;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}; last value: ${JSON.stringify(last)}`);
}

let admin: Rpc | undefined;
let victim: Rpc | undefined;
let adminRoot: string | undefined;
let victimRoot: string | undefined;
let folderCreated = false;
let groupCreated = false;
let userCreated = false;

try {
  adminRoot = await mkdtemp(path.join(tmpdir(), "wired-e2e-admin-"));
  victimRoot = await mkdtemp(path.join(tmpdir(), "wired-e2e-victim-"));
  process.stdout.write(`[e2e] env file: ${process.env.WIRED_ENV_FILE ?? ".env"} | suffix: ${suffix}\n`);

  const adminRpc = await connectRpc("admin", { WIRED_LOCAL_ROOT: adminRoot });
  admin = adminRpc;

  // ---------------------------------------------------------------------------
  step("server/preflight");
  const ping = await admin.call<PingResult>("wired_server", { action: "ping" });
  check(ping.pong === true, "PING did not return Pong");
  const status = await admin.call<StatusResult>("wired_status", { refresh: true });
  check(status.connection.state === "ready", "admin connection is not ready");
  check(status.server?.protocolVersion === "1.1", `unexpected protocol ${status.server?.protocolVersion}`);
  const uidA = status.self.id;
  check(Number.isInteger(uidA) && uidA > 0, "admin has no uid");
  for (const privilege of [
    "download",
    "upload",
    "create-folders",
    "alter-files",
    "delete-files",
    "create-accounts",
    "edit-accounts",
    "delete-accounts",
    "kick-users",
    "change-topic",
  ]) {
    check(status.privileges[privilege] === true, `admin account lacks privilege: ${privilege}`);
  }
  const banner = await admin.call<BannerResult>("wired_server", { action: "banner" });
  check(typeof banner.present === "boolean", "banner query returned invalid shape");
  const privileges = await admin.call<PrivilegesResult>("wired_server", { action: "privileges" });
  check(privileges.privileges?.download === true, "PRIVILEGES refresh mismatch");
  const selfInfo = await admin.call<InfoResult>("wired_server", { action: "info", user_id: uidA });
  check(selfInfo.login === status.self.login, "INFO login does not match status login");

  // ---------------------------------------------------------------------------
  step("files: folder/type/comment/upload/download/resume/move/delete");
  await admin.call("wired_folder", { path: remoteDir });
  folderCreated = true;
  await admin.call("wired_type", { path: remoteDir, type: 2 });
  check((await admin.call<StatResult>("wired_stat", { path: remoteDir })).typeName === "uploads", "TYPE 2 did not set uploads type");
  await admin.call("wired_type", { path: remoteDir, type: 1 });
  check((await admin.call<StatResult>("wired_stat", { path: remoteDir })).typeName === "directory", "TYPE 1 did not restore directory type");
  await admin.call("wired_comment", { path: remoteDir, comment: "wired-mcp e2e comment" });
  check((await admin.call<StatResult>("wired_stat", { path: remoteDir })).comment === "wired-mcp e2e comment", "comment was not stored");

  const payload = randomBytes(Math.floor(2.5 * 1024 * 1024));
  await writeFile(path.join(adminRoot, "input.bin"), payload);
  const remoteInput = `${remoteDir}/input.bin`;
  const upload = await admin.call<UploadResult>("wired_upload", { local_path: "input.bin", remote_path: remoteInput });
  check(upload.size === payload.length, "upload size mismatch");
  check(upload.checksum_verified === true, "upload checksum was not verified");
  check(upload.resumed_from === 0, "fresh upload did not start at offset 0");
  const remoteStat = await admin.call<StatResult>("wired_stat", { path: remoteInput });
  check(remoteStat.typeName === "file" && remoteStat.size === payload.length, "remote STAT mismatch after upload");
  check(remoteStat.checksum === upload.checksum, "remote checksum differs from local checksum");

  const listing = await admin.call<ListResult>("wired_list", { path: remoteDir });
  check(listing.entries.some((entry) => entry.path.endsWith("/input.bin")), "LIST lacks uploaded file");
  const search = await admin.call<ListResult>("wired_search", { query: "input.bin" });
  // Indexed servers may not re-index immediately after an upload; only validate the 420/421 reply shape.
  check(Array.isArray(search.entries), "SEARCH result shape invalid");
  check(search.entries.every((entry) => typeof entry.path === "string"), "SEARCH entry path invalid");

  const download = await admin.call<DownloadResult>("wired_download", { path: remoteInput, dest: "out.bin" });
  check(download.size === payload.length && download.checksum_verified === true, "fresh download verification failed");
  check(download.resumed_from === 0, "fresh download did not start at offset 0");
  check(sha256(await readFile(path.join(adminRoot, "out.bin"))) === sha256(payload), "downloaded bytes mismatch");

  const resumeOffset = Math.floor(1.2 * 1024 * 1024);
  await writeFile(path.join(adminRoot, "resumed.bin.part"), payload.subarray(0, resumeOffset));
  const resumeDownload = await admin.call<DownloadResult>("wired_download", { path: remoteInput, dest: "resumed.bin" });
  check(resumeDownload.resumed_from >= 1024 * 1024, "download did not resume from >= 1 MiB partial");
  check(resumeDownload.bytes_received === payload.length - resumeDownload.resumed_from, "resumed byte count mismatch");
  check(sha256(await readFile(path.join(adminRoot, "resumed.bin"))) === sha256(payload), "resumed download bytes mismatch");

  const existing = await admin.call<ToolError>("wired_download", { path: remoteInput, dest: "out.bin" }, { allowError: true });
  check(String(existing.error?.code) === "LOCAL_PATH", "existing destination was not rejected");

  await admin.call("wired_move", { from: remoteInput, to: `${remoteDir}/moved.bin` });
  const movedStat = await admin.call<StatResult>("wired_stat", { path: `${remoteDir}/moved.bin` });
  check(movedStat.size === payload.length, "MOVE lost file data");

  const duplicate = await admin.call<ToolError>(
    "wired_upload",
    { local_path: "input.bin", remote_path: `${remoteDir}/moved.bin` },
    { allowError: true },
  );
  check(Number(duplicate.error?.server_code) === 521 || /exists/i.test(duplicate.error?.message ?? ""), "duplicate upload was not rejected");

  await admin.call("wired_delete", { path: remoteDir });
  folderCreated = false;
  const deleted = await admin.call<ToolError>("wired_stat", { path: remoteDir }, { allowError: true });
  check(Number(deleted.error?.server_code) === 520 || /not found/i.test(deleted.error?.message ?? ""), "deleted folder still exists");

  // ---------------------------------------------------------------------------
  step("accounts: create/read/edit/list temp group and user");
  await admin.call("wired_accounts", { action: "create_group", name: groupName, privileges: { download: true } });
  groupCreated = true;
  let group = await admin.call<AccountGroupResult>("wired_accounts", { action: "read_group", name: groupName });
  check(group.privileges.download === true && group.privileges.upload === false, "group create privileges mismatch");
  await admin.call("wired_accounts", { action: "edit_group", name: groupName, privileges: { upload: true } });
  group = await admin.call<AccountGroupResult>("wired_accounts", { action: "read_group", name: groupName });
  check(group.privileges.download === true && group.privileges.upload === true, "edit_group did not merge privileges");

  await admin.call("wired_accounts", {
    action: "create_user",
    name: accountName,
    password: password1,
    group: groupName,
    privileges: { "get-user-info": true },
  });
  userCreated = true;
  let user = await admin.call<AccountUserResult>("wired_accounts", { action: "read_user", name: accountName });
  check(user.group === groupName && user.password_set === true, "temp user create mismatch");
  check(user.privileges["get-user-info"] === true && user.privileges.download === false, "temp user privileges mismatch");
  await admin.call("wired_accounts", {
    action: "edit_user",
    name: accountName,
    password: password2,
    group: "",
    privileges: { download: true },
  });
  user = await admin.call<AccountUserResult>("wired_accounts", { action: "read_user", name: accountName });
  check(user.group === "" && user.password_set === true, "edit_user group/password mismatch");
  check(user.privileges["get-user-info"] === true && user.privileges.download === true, "edit_user did not merge privileges");
  const userNames = (await admin.call<UserListResult>("wired_accounts", { action: "list_users" })).users;
  const groupNames = (await admin.call<GroupListResult>("wired_accounts", { action: "list_groups" })).groups;
  check(userNames.includes(accountName) && groupNames.includes(groupName), "account listings missing temp entries");

  // ---------------------------------------------------------------------------
  step("victim login and long-poll DM");
  const victimRpc = await connectRpc("victim", {
    WIRED_LOCAL_ROOT: victimRoot,
    WIRED_USERNAME: accountName,
    WIRED_PASSWORD: password2,
    WIRED_NICK: initialNick,
    WIRED_STATUS: "initial status",
  });
  victim = victimRpc;
  const victimPing = await victim.call<PingResult>("wired_server", { action: "ping" });
  check(victimPing.pong === true, "victim PING failed");
  let victimStatus = await victim.call<StatusResult>("wired_status");
  check(victimStatus.connection.state === "ready", "victim connection is not ready");
  check(victimStatus.self.nick === initialNick, "victim nick mismatch");
  let uidB = victimStatus.self.id;
  check(uidB !== uidA, "victim received the same uid as admin");

  await waitUntil(
    () => adminRpc.call<StatusResult>("wired_status", { refresh: true }),
    (value) => value.users.some((entry) => entry.id === uidB),
    "admin cache to include victim",
  );

  const cursor = (await admin.call<StatusResult>("wired_status")).events.latest_cursor;
  const dmText = `e2e-dm-${suffix}`;
  const dmWait = admin.call<EventsResult>("wired_events", {
    since: cursor,
    wait_ms: 5000,
    limit: 20,
    types: ["private_message"],
  });
  await sleep(150);
  await victim.call("wired_dm", { user_id: uidA, message: dmText });
  const dmEvents = await dmWait;
  check(
    dmEvents.events.some((event) => event.type === "private_message" && event.user === uidB && event.message === dmText),
    "long-poll did not return victim DM",
  );

  // ---------------------------------------------------------------------------
  step("profile: nick/status/icon image, reconnect reapplies desired profile");
  const iconBytes = Buffer.from(PNG_1X1, "base64");
  await writeFile(path.join(victimRoot, "icon.png"), iconBytes);
  const profile = await victim.call<ProfileResult>("wired_profile", {
    nick: newNick,
    status: "e2e profile status",
    icon: 7,
    icon_image_path: "icon.png",
  });
  check(profile.updated.includes("nick") && profile.updated.includes("status") && profile.updated.includes("icon"), "profile update incomplete");
  await victim.call("wired_session", { action: "reconnect" });
  victimStatus = await victim.call<StatusResult>("wired_status");
  uidB = victimStatus.self.id;
  check(victimStatus.connection.state === "ready", "victim reconnect failed");
  check(victimStatus.self.nick === newNick && victimStatus.self.status === "e2e profile status", "desired profile not reapplied after reconnect");
  check(victimStatus.self.icon === 7, "desired icon not reapplied after reconnect");

  const imageInfo = await waitUntil(
    async () => {
      await adminRpc.call("wired_status", { refresh: true });
      const raw = await adminRpc.raw("wired_server", { action: "info", user_id: uidB });
      return { raw, info: parseResult<InfoResult>(raw) };
    },
    (value) =>
      value.info.nick === newNick &&
      value.info.status === "e2e profile status" &&
      value.info.hasImage === true &&
      value.raw.content.some((block) => block.type === "image" && block.mimeType === "image/png"),
    "admin to receive victim profile and PNG icon",
  );
  check(imageInfo.info.icon === 7, "victim icon id changed");

  // ---------------------------------------------------------------------------
  step("private rooms: invite/join/topic/say/action/leave/decline");
  const room1 = (await admin.call<RoomResult>("wired_rooms", { action: "create_private" })).chat_id;
  check(Number.isInteger(room1) && room1 > 0, "create_private returned invalid chat id");
  await admin.call("wired_rooms", { action: "invite", chat_id: room1, user_id: uidB });
  await waitForEvent(
    victim,
    (event) => event.type === "private_chat_invited" && event.chat === room1 && event.user === uidA,
    "victim private_chat_invited",
  );
  const joined = await victim.call<RoomResult>("wired_rooms", { action: "join", chat_id: room1 });
  check(joined.joined === true, "victim JOIN private room failed");
  await waitForEvent(
    admin,
    (event) => event.type === "user_joined" && event.chat === room1 && event.user === uidB,
    "admin user_joined private room",
  );

  let who = await admin.call<WhoResult>("wired_rooms", { action: "who", chat_id: room1 });
  check(who.members.some((member) => member.id === uidA), "room WHO lacks admin");
  check(who.members.some((member) => member.id === uidB), "room WHO lacks victim");
  await admin.call("wired_rooms", { action: "set_topic", chat_id: room1, topic: "e2e private topic" });
  await waitForEvent(
    victim,
    (event) => event.type === "topic_changed" && event.chat === room1 && event.topic === "e2e private topic",
    "victim topic_changed",
  );
  who = await admin.call<WhoResult>("wired_rooms", { action: "who", chat_id: room1 });
  check(who.topic === "e2e private topic", "cached private topic mismatch");

  await victim.call("wired_send", { chat_id: room1, message: "e2e say message", kind: "say" });
  const sayEvent = await waitForEvent(
    admin,
    (event) => event.type === "chat" && event.chat === room1 && event.user === uidB && event.message === "e2e say message",
    "admin chat event in private room",
  );
  check(sayEvent.type === "chat", "say event type mismatch");

  await admin.call("wired_send", { chat_id: room1, message: "e2e action message", kind: "me" });
  await waitForEvent(
    victim,
    (event) => event.type === "action" && event.chat === room1 && event.user === uidA && event.message === "e2e action message",
    "victim action event in private room",
  );

  await victim.call("wired_rooms", { action: "leave", chat_id: room1 });
  await waitForEvent(
    admin,
    (event) => event.type === "user_left" && event.chat === room1 && event.user === uidB,
    "admin user_left private room",
  );
  who = await admin.call<WhoResult>("wired_rooms", { action: "who", chat_id: room1 });
  check(!who.members.some((member) => member.id === uidB), "victim still in private room WHO after LEAVE");
  await admin.call("wired_rooms", { action: "leave", chat_id: room1 });

  const room2 = (await admin.call<RoomResult>("wired_rooms", { action: "create_private" })).chat_id;
  await admin.call("wired_rooms", { action: "invite", chat_id: room2, user_id: uidB });
  await waitForEvent(
    victim,
    (event) => event.type === "private_chat_invited" && event.chat === room2 && event.user === uidA,
    "victim second private_chat_invited",
  );
  await victim.call("wired_rooms", { action: "decline", chat_id: room2 });
  await waitForEvent(
    admin,
    (event) => event.type === "private_chat_declined" && event.chat === room2 && event.user === uidB,
    "admin private_chat_declined",
  );
  await admin.call("wired_rooms", { action: "leave", chat_id: room2 });

  // ---------------------------------------------------------------------------
  step("moderation: kick temp user");
  const kickMessage = `e2e kick ${suffix}`;
  const kick = await admin.call<RoomResult>("wired_moderate", { action: "kick", user_id: uidB, message: kickMessage });
  check(kick.accepted === true, "kick was not accepted");
  const victimAfterKick = await waitUntil(
    () => victimRpc.call<StatusResult>("wired_status"),
    (value) => value.connection.state !== "ready",
    "victim disconnect after kick",
  );
  check(victimAfterKick.connection.state === "disconnected", `victim state after kick is ${victimAfterKick.connection.state}`);
  check(victimAfterKick.connection.auto_reconnect === false, "victim auto-reconnect enabled after kick");
  check(String(victimAfterKick.connection.last_error?.code) === "KICKED", "victim last_error is not KICKED");
  const kickEvent = await waitForEvent(
    victim,
    (event) => event.type === "kicked" && event.victim === uidB && event.message === kickMessage,
    "victim kicked event",
  );
  check(kickEvent.killer === uidA, "kicked event killer uid mismatch");
  await waitForEvent(
    admin,
    (event) => event.type === "kicked" && event.victim === uidB && event.message === kickMessage,
    "admin kicked event",
  );
  const adminAfterKick = await admin.call<StatusResult>("wired_status", { refresh: true });
  check(adminAfterKick.connection.state === "ready", "admin disconnected after kicking victim");
  check(!adminAfterKick.users.some((entry) => entry.id === uidB), "kicked victim still in admin users cache");
  await victim.close();
  victim = undefined;

  // ---------------------------------------------------------------------------
  step("cleanup temp account/group");
  await admin.call("wired_accounts", { action: "delete_user", name: accountName });
  userCreated = false;
  await admin.call("wired_accounts", { action: "delete_group", name: groupName });
  groupCreated = false;
  const remainingUsers = (await admin.call<UserListResult>("wired_accounts", { action: "list_users" })).users;
  const remainingGroups = (await admin.call<GroupListResult>("wired_accounts", { action: "list_groups" })).groups;
  check(!remainingUsers.includes(accountName), "temp user still listed after delete");
  check(!remainingGroups.includes(groupName), "temp group still listed after delete");

  // ---------------------------------------------------------------------------
  step("session reconnect and event stream");
  await admin.call("wired_session", { action: "reconnect" });
  const afterReconnect = await admin.call<StatusResult>("wired_status", { refresh: true });
  check(afterReconnect.connection.state === "ready", "admin reconnect failed");
  check((await admin.call<PingResult>("wired_server", { action: "ping" })).pong === true, "admin PING failed after reconnect");
  const stream = await admin.call<EventsResult>("wired_events", { since: 0, limit: 500, wait_ms: 0 });
  check(
    stream.events.some((event) => event.type === "connection" && event.state === "ready"),
    "event stream lacks connection ready event",
  );

  process.stdout.write(`[e2e] PASS (${checks} assertions)\n`);
} catch (error) {
  process.stderr.write(`[e2e] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  try {
    if (victim) await victim.close();
  } catch {
    // Best-effort cleanup.
  }
  if (admin) {
    try {
      if (folderCreated) await admin.call("wired_delete", { path: remoteDir }, { allowError: true });
    } catch {
      // Best-effort cleanup.
    }
    try {
      if (userCreated) await admin.call("wired_accounts", { action: "delete_user", name: accountName }, { allowError: true });
    } catch {
      // Best-effort cleanup.
    }
    try {
      if (groupCreated) await admin.call("wired_accounts", { action: "delete_group", name: groupName }, { allowError: true });
    } catch {
      // Best-effort cleanup.
    }
    await admin.close();
  }
  if (adminRoot) await rm(adminRoot, { recursive: true, force: true });
  if (victimRoot) await rm(victimRoot, { recursive: true, force: true });
}
