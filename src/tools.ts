import { readFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  encodeCommand,
  encodePrivileges,
  encodeRightsChanges,
  emptyPrivileges,
  FILE_TYPE_NAMES,
  guessMimeType,
  MAX_TEXT_BYTES,
  mergePrivileges,
  normalizeId64Input,
  normalizeRemotePath,
  outcomeUnknownPayload,
  passwordToken,
  PUBLIC_CHAT,
  remoteBasename,
  serializeError,
  toErrorMessage,
  WiredError,
  type ClientInfo,
  type Privileges,
} from "@wired/client";
import { prepareText, requirePermission, styleAttributes, type McpClient } from "./access.ts";
import type { LocalSandbox } from "./local-files.ts";
import { downloadFile, uploadFile, type TransferProgress } from "./transfers.ts";

type ExtraLike = {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: unknown) => Promise<void>;
};

interface InputToolResult {
  content: CallToolResult["content"];
  isError?: boolean;
}

function jsonResult(data: unknown, extraContent: CallToolResult["content"] = []): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }, ...extraContent],
  };
}

function errorResult(error: unknown): CallToolResult {
  const outcome = outcomeUnknownPayload(error);
  if (outcome) {
    return {
      content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }],
    };
  }
  const serialized = serializeError(error);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: serialized }, null, 2) }],
  };
}

async function runTool(fn: () => Promise<InputToolResult>): Promise<CallToolResult> {
  try {
    return (await fn()) as CallToolResult;
  } catch (error) {
    return errorResult(error);
  }
}

async function sendProgress(
  extra: ExtraLike | undefined,
  progress: number,
  total: number,
  message: string,
): Promise<void> {
  const token = extra?._meta?.progressToken;
  if (token === undefined || !extra?.sendNotification) return;
  try {
    await extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken: token, progress, total, message },
    });
  } catch {
    // Progress notifications are best-effort.
  }
}

function progressForExtra(extra: ExtraLike | undefined): (progress: TransferProgress) => void {
  return (progress) => {
    const total = Math.max(1, progress.total);
    const percent = progress.total > 0 ? Math.round((progress.transferred / progress.total) * 100) : 0;
    const queued = progress.position ? ` (queue position ${progress.position})` : "";
    let message = progress.message ?? progress.phase;
    if (progress.phase !== "queued") message = `${progress.phase} ${percent}% (${progress.transferred}/${progress.total} bytes)`;
    void sendProgress(extra, progress.transferred, total, `${message}${queued}`);
  };
}

function imageBlock(data: Buffer): CallToolResult["content"][number] | undefined {
  const mime = guessMimeType(data);
  if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime)) {
    return { type: "image", data: data.toString("base64"), mimeType: mime };
  }
  return undefined;
}

function needString(value: string | undefined, name: string, action: string): string {
  if (value === undefined) throw new WiredError("INVALID_ARGUMENT", `${name} is required for action ${action}`);
  return value;
}

function needInt(value: number | undefined, name: string, action: string): number {
  if (value === undefined) throw new WiredError("INVALID_ARGUMENT", `${name} is required for action ${action}`);
  return value;
}

function enforceText(value: string, what: string): void {
  if (value.length === 0) throw new WiredError("INVALID_ARGUMENT", `${what} must not be empty`);
  if (Buffer.byteLength(value, "utf8") > MAX_TEXT_BYTES) {
    throw new WiredError("INVALID_ARGUMENT", `${what} exceeds the server's ${MAX_TEXT_BYTES}-byte text limit`);
  }
}

function validateRemotePath(input: string): string {
  return normalizeRemotePath(input);
}

function validateRemoteFilePath(dest: string | undefined, remotePath: string): string {
  if (dest && dest.trim() !== "") return dest.trim();
  return remoteBasename(remotePath);
}

async function ensureReady(client: McpClient, extra: ExtraLike | undefined, timeoutMs = 15000): Promise<void> {
  await client.waitUntilReady(timeoutMs, extra?.signal);
}

/** MCP status output: the client snapshot plus the sandboxed local root. */
function statusView(client: McpClient): Record<string, unknown> {
  const snapshot = client.statusSnapshot();
  return {
    ...snapshot,
    connection: { ...snapshot.connection, local_root: client.config.localRoot },
  };
}

const privilegePatchShape = {
  "get-user-info": z.boolean().optional(),
  broadcast: z.boolean().optional(),
  "post-news": z.boolean().optional(),
  "clear-news": z.boolean().optional(),
  download: z.boolean().optional(),
  upload: z.boolean().optional(),
  "upload-anywhere": z.boolean().optional(),
  "create-folders": z.boolean().optional(),
  "alter-files": z.boolean().optional(),
  "delete-files": z.boolean().optional(),
  "view-dropboxes": z.boolean().optional(),
  "create-accounts": z.boolean().optional(),
  "edit-accounts": z.boolean().optional(),
  "delete-accounts": z.boolean().optional(),
  "elevate-privileges": z.boolean().optional(),
  "kick-users": z.boolean().optional(),
  "ban-users": z.boolean().optional(),
  "cannot-be-kicked": z.boolean().optional(),
  "download-speed": z.number().int().min(0).optional(),
  "upload-speed": z.number().int().min(0).optional(),
  "download-limit": z.number().int().min(0).optional(),
  "upload-limit": z.number().int().min(0).optional(),
  "change-topic": z.boolean().optional(),
};

function describeAccount(account: {
  name: string;
  group?: string;
  password?: string;
  privileges: Privileges;
  rights?: { settings: Record<string, boolean | null>; effective: string[]; raw?: { rights?: string; effective?: string } };
  inviter?: string;
}) {
  return {
    name: account.name,
    ...(account.group !== undefined ? { group: account.group } : {}),
    password_set: Boolean(account.password),
    privileges: account.privileges,
    ...(account.rights !== undefined ? { rights: account.rights } : {}),
    ...(account.inviter !== undefined ? { inviter: account.inviter } : {}),
  };
}

export function registerTools(server: McpServer, client: McpClient, sandbox: LocalSandbox): void {
  server.registerTool(
    "wired_status",
    {
      title: "Wired status",
      description:
        "Current Wired connection state, server info, your uid/profile, named privileges, users, chats/topics and event cursor. Waits briefly for an in-progress initial connection before returning. Set refresh=true to re-request PRIVILEGES and the public WHO list. Works while disconnected.",
      inputSchema: {
        refresh: z.boolean().optional().describe("Re-fetch privileges and public user list from the server"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        if (args.refresh) {
          await ensureReady(client, extra as ExtraLike);
          await client.refreshPrivileges();
          await client.who(PUBLIC_CHAT);
        } else if (!client.isReady) {
          try {
            await client.waitUntilReady(2000, extra?.signal);
          } catch {
            // Report the current snapshot when not connected quickly enough, auth failed, or disconnected.
          }
        }
        return jsonResult(statusView(client));
      }),
  );

  server.registerTool(
    "wired_session",
    {
      title: "Wired session control",
      description:
        "Force a fresh connection with action=reconnect (waits until logged in and synced), close the connection with action=disconnect (disables automatic reconnect until reconnect is called), or action=accept_certificate to replace a mismatched pinned TLS certificate after showing old/new SHA-256 fingerprints to the user and receiving explicit confirmation through MCP elicitation. Never accepts automatically.",
      inputSchema: {
        action: z.enum(["reconnect", "disconnect", "accept_certificate"]).describe("Session operation"),
      },
    },
    async (args) =>
      runTool(async () => {
        if (args.action === "accept_certificate") {
          const mismatch = client.tlsMismatch;
          if (!mismatch) {
            throw new WiredError("NO_CERTIFICATE_MISMATCH", "There is no pending TLS certificate mismatch to accept");
          }
          const message =
            `Wired server ${client.config.host}:${client.config.port} presented a different TLS certificate.\n` +
            `Previously pinned SHA-256: ${mismatch.expected}\n` +
            `New certificate SHA-256: ${mismatch.actual}\n` +
            `Accept this new certificate and replace the saved pin?`;
          let result;
          try {
            result = await server.server.elicitInput({
              message,
              requestedSchema: {
                type: "object",
                properties: {
                  accept: {
                    type: "boolean",
                    title: "Accept the new certificate fingerprint",
                    description: "Only accept after verifying the new SHA-256 fingerprint out of band if possible.",
                  },
                },
                required: ["accept"],
              },
            });
          } catch (error) {
            throw new WiredError(
              "USER_CONFIRMATION_UNAVAILABLE",
              `The MCP client could not ask the user to confirm the certificate: ${toErrorMessage(error)}. Edit the configured fingerprint manually instead.`,
            );
          }
          if (result.action !== "accept" || (result.content as Record<string, unknown> | undefined)?.accept !== true) {
            throw new WiredError("CERTIFICATE_NOT_ACCEPTED", "The user did not accept the new TLS certificate fingerprint");
          }
          const trusted = await client.trustCertificate(mismatch.actual);
          return jsonResult({
            accepted: true,
            fingerprint_sha256: mismatch.actual,
            persisted_to: trusted.persisted_to,
            status: statusView(client),
          });
        }
        if (args.action === "disconnect") {
          await client.disconnect();
          return jsonResult(statusView(client));
        }
        try {
          await client.reconnect();
        } catch (error) {
          throw new WiredError(
            error instanceof WiredError ? error.code : "RECONNECT_FAILED",
            `Reconnect failed: ${toErrorMessage(error)}`,
            { details: { status: statusView(client) } },
          );
        }
        return jsonResult(statusView(client));
      }),
  );

  server.registerTool(
    "wired_events",
    {
      title: "Wired events",
      description:
        "Read normalized asynchronous events (chat, action, private_message, reaction, application, setting_changed, picture_result, user_joined, user_left, user_changed, kicked, banned, broadcast, news_posted, private_chat_invited, private_chat_declined, user_image, topic_changed, privileges_changed, server_info, server_error, connection). Long-polls up to wait_ms when no event is buffered. If since is omitted, continues after the last delivered cursor. Returns next_cursor/latest_cursor and reports gaps when the buffer wrapped.",
      inputSchema: {
        since: z.number().int().min(0).optional().describe("Return events with seq > since; defaults to last delivered cursor"),
        wait_ms: z.number().int().min(0).max(60000).optional().describe("Long-poll wait in milliseconds when no events are available (max 60000)"),
        limit: z.number().int().min(1).max(500).optional().describe("Maximum events to return (default 100)"),
        types: z.array(z.string()).optional().describe("Only return these event types"),
        chat_id: z.number().int().positive().optional().describe("Only return events for this chat id"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        const result = await client.events({
          since: args.since,
          waitMs: args.wait_ms,
          limit: args.limit,
          types: args.types,
          chatId: args.chat_id,
          signal: extra.signal,
        });
        return jsonResult(result);
      }),
  );

  server.registerTool(
    "wired_server",
    {
      title: "Wired server and user inspection",
      description:
        "Read-only protocol queries: action=ping (round-trip PING/Pong), action=banner (server banner image, BANNER 203), action=privileges (re-fetch PRIVILEGES 602), action=info (extended client INFO 308 for user_id including active downloads/uploads; when the account lacks get-user-info the server returns 516 and this reports available=false instead of a tool error).",
      inputSchema: {
        action: z.enum(["ping", "banner", "privileges", "info"]).describe("Query to perform"),
        user_id: z.number().int().positive().optional().describe("User id for action=info"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        if (args.action === "ping") {
          const rtt = await client.ping();
          return jsonResult({ pong: true, rtt_ms: Math.round(rtt * 100) / 100 });
        }
        if (args.action === "privileges") {
          return jsonResult({ privileges: await client.refreshPrivileges() });
        }
        if (args.action === "banner") {
          const base64 = await client.banner();
          if (!base64) return jsonResult({ present: false, bytes: 0 });
          const bytes = Buffer.from(base64, "base64");
          const mime = guessMimeType(bytes);
          const block = imageBlock(bytes);
          return jsonResult(
            { present: true, bytes: bytes.length, mime, image_included: block !== undefined },
            block ? [block] : [],
          );
        }
        const userId = needInt(args.user_id, "user_id", "info");
        let info: ClientInfo;
        try {
          info = await client.info(userId);
        } catch (error) {
          if (error instanceof WiredError && error.serverCode === 516) {
            return jsonResult({
              available: false,
              user_id: userId,
              code: 516,
              message: error.message,
              note: "INFO requires get-user-info; member accounts without that privilege cannot see address or host. This is a normal service answer, not a failed query.",
            });
          }
          throw error;
        }
        const image = client.getImage(userId);
        const block = image && info.hasImage ? imageBlock(image) : undefined;
        return jsonResult(info, block ? [block] : []);
      }),
  );

  server.registerTool(
    "wired_profile",
    {
      title: "Wired profile",
      description:
        "Update your own client profile: nick (NICK), status (STATUS), icon id and optional custom icon image from a local file (ICON). At least one field is required. Profile changes are re-applied after reconnect (icon image too).",
      inputSchema: {
        nick: z.string().min(1).optional().describe("New nickname"),
        status: z.string().optional().describe("New status message; empty string clears it"),
        icon: z.number().int().min(0).optional().describe("Icon id"),
        icon_image_path: z.string().optional().describe("Local image file path inside the configured local root"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        if (
          args.nick === undefined &&
          args.status === undefined &&
          args.icon === undefined &&
          args.icon_image_path === undefined
        ) {
          throw new WiredError("INVALID_ARGUMENT", "Provide at least one of nick, status, icon, icon_image_path");
        }
        requirePermission(client, "write", "wired_profile");
        await ensureReady(client, extra as ExtraLike);
        let imageBytes: Buffer | undefined;
        let imageBase64: string | undefined;
        if (args.icon_image_path !== undefined) {
          const file = await sandbox.existingFile(args.icon_image_path);
          imageBytes = await readFile(file.realPath);
          if (imageBytes.length === 0) throw new WiredError("INVALID_ARGUMENT", "Icon image file is empty");
          imageBase64 = imageBytes.toString("base64");
        }
        const nickname = args.nick !== undefined ? prepareText(client, args.nick, "nick", { kind: "line" }) : undefined;
        const status = args.status !== undefined ? prepareText(client, args.status, "status", { kind: "line", allowEmpty: true }) : undefined;
        const desired = client.getDesiredProfile();
        const self = client.selfUid !== undefined ? client.users.get(client.selfUid) : undefined;
        const iconId = args.icon ?? desired.icon ?? self?.icon ?? 0;
        const planned: { command: string; args: string[]; label: string }[] = [];
        if (nickname !== undefined) {
          planned.push({ command: "NICK", args: [nickname], label: "nick" });
        }
        if (status !== undefined) {
          planned.push({ command: "STATUS", args: [status], label: "status" });
        }
        if (imageBase64 !== undefined) {
          planned.push({ command: "ICON", args: [String(iconId), imageBase64], label: "icon" });
        } else if (args.icon !== undefined) {
          planned.push({ command: "ICON", args: [String(iconId)], label: "icon" });
        }
        for (const item of planned) encodeCommand(item.command, item.args);
        const updated: string[] = [];
        for (const item of planned) {
          await client.fence(item.command, item.args);
          updated.push(item.label);
        }
        client.rememberProfile({
          ...(nickname !== undefined ? { nick: nickname } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(args.icon !== undefined || imageBase64 !== undefined ? { icon: iconId } : {}),
          ...(imageBase64 !== undefined ? { iconImageBase64: imageBase64 } : {}),
        });
        if (client.selfUid !== undefined) {
          const cached = client.users.get(client.selfUid);
          if (cached) {
            if (nickname !== undefined) cached.nick = nickname;
            if (status !== undefined) cached.status = status;
            if (args.icon !== undefined || imageBase64 !== undefined) cached.icon = iconId;
            if (imageBytes !== undefined) {
              client.images.set(client.selfUid, imageBytes);
              cached.hasImage = true;
            }
          }
        }
        const snapshot = statusView(client);
        return jsonResult({ updated, desired: client.getDesiredProfile(), self: snapshot.self });
      }),
  );

  server.registerTool(
    "wired_send",
    {
      title: "Send chat message",
      description:
        "Send a chat message or action (ME) to a chat you are in. Wired 1.2 supports style ranges, multiline text when the server grants lines > 1, reply (change 2), and pictures (SAY; picture_ids from wired_pictures upload). Message may be empty only with pictures. Success means the server accepted the command; the echoed message arrives as a `chat`/`action` event. Requires WIRED_ALLOW_WRITE=1.",
      inputSchema: {
        chat_id: z.number().int().positive().describe("Chat id (public chat is 1)"),
        message: z.string().describe("Message text (may be empty when picture_ids are supplied)"),
        kind: z.enum(["say", "me"]).optional().describe("say (default) or me (action)"),
        style: z.string().optional().describe("Wired 1.2 formatted-text style attribute, e.g. bold:0,4 link:5,12:https://example.org"),
        reply: z.union([z.string().min(1), z.number().int().positive()]).optional().describe("Entry id64 to answer (change 2)"),
        picture_ids: z.array(z.union([z.string().min(1), z.number().int().positive()])).optional().describe("Picture ids from wired_pictures upload (SAY only)"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_send");
        await ensureReady(client, extra as ExtraLike);
        const kind = args.kind ?? "say";
        const pictureIds = (args.picture_ids ?? []).map((id) => normalizeId64Input(id, "picture_id"));
        if (pictureIds.length > 0 && kind === "me") {
          throw new WiredError("INVALID_ARGUMENT", "ME actions cannot carry pictures");
        }
        const message = prepareText(client, args.message, "message", { allowEmpty: pictureIds.length > 0 });
        const attrs = styleAttributes(client, message, args.style);
        if (args.reply !== undefined) {
          if (!client.hasCapabilityVersion("change", 2)) {
            throw new WiredError("CAPABILITY_UNAVAILABLE", "Reply needs Wired 1.2 change capability version 2");
          }
          attrs.push(["reply", normalizeId64Input(args.reply, "reply")]);
        }
        if (pictureIds.length > 0) {
          if (!client.hasCapability("pictures")) {
            throw new WiredError("CAPABILITY_UNAVAILABLE", "Pictures need Wired 1.2 pictures capability");
          }
          attrs.push(["pictures", pictureIds.join("\x1d")]);
        }
        const lines = message === "" ? 0 : message.split("\n").length;
        const chat = client.chats.get(args.chat_id);
        if (!chat || client.selfUid === undefined || !chat.members.has(client.selfUid)) {
          throw new WiredError("NOT_IN_CHAT", `You are not a member of chat ${args.chat_id}; join it first`);
        }
        const sent = await client.sendChat(args.chat_id, message, kind, attrs);
        return jsonResult({
          accepted: true,
          chat_id: args.chat_id,
          kind,
          lines,
          ...(pictureIds.length > 0 ? { picture_ids: pictureIds } : {}),
          ...(args.reply !== undefined ? { reply: normalizeId64Input(args.reply, "reply") } : {}),
          ...(sent.id !== undefined ? { id: sent.id } : {}),
        });
      }),
  );

  server.registerTool(
    "wired_dm",
    {
      title: "Send private message",
      description: "Send a private message (MSG) to a connected user. Wired 1.2 supports style, multiline text and pictures (picture_ids from wired_pictures upload). Message may be empty only with pictures. Requires WIRED_ALLOW_WRITE=1.",
      inputSchema: {
        user_id: z.number().int().positive().describe("Recipient user id"),
        message: z.string().describe("Message text (may be empty when picture_ids are supplied)"),
        style: z.string().optional().describe("Wired 1.2 style attribute"),
        picture_ids: z.array(z.union([z.string().min(1), z.number().int().positive()])).optional().describe("Picture ids from wired_pictures upload"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_dm");
        await ensureReady(client, extra as ExtraLike);
        const pictureIds = (args.picture_ids ?? []).map((id) => normalizeId64Input(id, "picture_id"));
        const message = prepareText(client, args.message, "message", { allowEmpty: pictureIds.length > 0 });
        const attrs = styleAttributes(client, message, args.style);
        if (pictureIds.length > 0) {
          if (!client.hasCapability("pictures")) {
            throw new WiredError("CAPABILITY_UNAVAILABLE", "Pictures need Wired 1.2 pictures capability");
          }
          attrs.push(["pictures", pictureIds.join("\x1d")]);
        }
        await client.sendPrivate(args.user_id, message, attrs);
        return jsonResult({
          accepted: true,
          user_id: args.user_id,
          ...(pictureIds.length > 0 ? { picture_ids: pictureIds } : {}),
        });
      }),
  );

  server.registerTool(
    "wired_rooms",
    {
      title: "Chat rooms and private chats",
      description:
        "Chat room operations. action=who: list members of a joined chat plus cached topic (WHO). action=create_private: create a private chat (PRIVCHAT) and return its chat_id. action=invite: invite user_id to chat_id (INVITE; order user, chat). action=join: accept/join a chat (JOIN), then fetches WHO if joined. action=leave: leave a private chat (LEAVE). action=decline: decline a private chat invitation (DECLINE). action=set_topic: set the topic of chat_id (TOPIC), optionally with Wired 1.2 style. Write actions need WIRED_ALLOW_WRITE=1.",
      inputSchema: {
        action: z.enum(["who", "create_private", "invite", "join", "leave", "decline", "set_topic"]).describe("Room operation"),
        chat_id: z.number().int().positive().optional().describe("Chat id"),
        user_id: z.number().int().positive().optional().describe("User id for invite"),
        topic: z.string().optional().describe("Topic text for set_topic"),
        style: z.string().optional().describe("Wired 1.2 style attribute for set_topic"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        if (args.action === "who") {
          const chatId = needInt(args.chat_id, "chat_id", "who");
          const users = await client.who(chatId);
          const chat = client.chats.get(chatId);
          return jsonResult({
            chat_id: chatId,
            topic: chat?.topic ?? null,
            members: users.map((user) => client.userView(user)),
          });
        }
        requirePermission(client, "write", `wired_rooms.${args.action}`);
        if (args.action === "create_private") {
          const chatId = await client.privChat();
          const chat = client.chats.get(chatId);
          return jsonResult({ chat_id: chatId, topic: chat?.topic ?? null });
        }
        if (args.action === "invite") {
          const chatId = needInt(args.chat_id, "chat_id", "invite");
          const userId = needInt(args.user_id, "user_id", "invite");
          if (chatId === PUBLIC_CHAT) throw new WiredError("INVALID_ARGUMENT", "Cannot invite to the public chat");
          const chat = client.chats.get(chatId);
          if (!chat || client.selfUid === undefined || !chat.members.has(client.selfUid)) {
            throw new WiredError("NOT_IN_CHAT", `You are not a member of chat ${chatId}`);
          }
          if (chat.members.has(userId)) {
            return jsonResult({ accepted: true, chat_id: chatId, user_id: userId, already_member: true });
          }
          await client.fence("INVITE", [String(userId), String(chatId)]);
          return jsonResult({ accepted: true, chat_id: chatId, user_id: userId });
        }
        if (args.action === "join") {
          const chatId = needInt(args.chat_id, "chat_id", "join");
          const existing = client.chats.get(chatId);
          const alreadyMember =
            existing !== undefined && client.selfUid !== undefined && existing.members.has(client.selfUid);
          if (alreadyMember) {
            const users = await client.who(chatId);
            return jsonResult({
              accepted: true,
              chat_id: chatId,
              joined: true,
              already_member: true,
              topic: existing?.topic ?? null,
              members: users.map((user) => client.userView(user)),
            });
          }
          try {
            await client.fence("JOIN", [String(chatId)]);
          } catch (error) {
            if (error instanceof WiredError && Number(error.serverCode ?? error.code) === 540) {
              return jsonResult({
                accepted: true,
                chat_id: chatId,
                joined: false,
                note: "Server refused JOIN (unknown/expired chat). No membership was added.",
              });
            }
            throw error;
          }
          const users = await client.probeWho(chatId);
          if (users === null) {
            return jsonResult({
              accepted: true,
              chat_id: chatId,
              joined: false,
              note: "Server silently ignored JOIN (unknown/expired chat). No membership was added.",
            });
          }
          return jsonResult({
            accepted: true,
            chat_id: chatId,
            joined: true,
            topic: client.chats.get(chatId)?.topic ?? null,
            members: users.map((user) => client.userView(user)),
          });
        }
        if (args.action === "leave") {
          const chatId = needInt(args.chat_id, "chat_id", "leave");
          if (chatId === PUBLIC_CHAT) throw new WiredError("INVALID_ARGUMENT", "Cannot leave the public chat");
          const chat = client.chats.get(chatId);
          if (!chat || client.selfUid === undefined || !chat.members.has(client.selfUid)) {
            throw new WiredError("NOT_IN_CHAT", `You are not a member of chat ${chatId}`);
          }
          await client.fence("LEAVE", [String(chatId)]);
          // The server removes the user before broadcasting 303, so the leaver gets no confirmation.
          client.chats.delete(chatId);
          return jsonResult({ accepted: true, chat_id: chatId });
        }
        if (args.action === "decline") {
          const chatId = needInt(args.chat_id, "chat_id", "decline");
          if (chatId === PUBLIC_CHAT) throw new WiredError("INVALID_ARGUMENT", "Cannot decline the public chat");
          await client.fence("DECLINE", [String(chatId)]);
          return jsonResult({ accepted: true, chat_id: chatId });
        }
        const chatId = needInt(args.chat_id, "chat_id", "set_topic");
        const inputTopic = needString(args.topic, "topic", "set_topic");
        const topic = prepareText(client, inputTopic, "topic", { kind: "line" });
        const topicAttrs = styleAttributes(client, topic, args.style);
        if (chatId !== PUBLIC_CHAT) {
          const chat = client.chats.get(chatId);
          if (!chat || client.selfUid === undefined || !chat.members.has(client.selfUid)) {
            throw new WiredError("NOT_IN_CHAT", `You are not a member of chat ${chatId}`);
          }
        }
        const result = await client.setTopic(chatId, topic, topicAttrs);
        return jsonResult({
          accepted: true,
          chat_id: chatId,
          topic: client.chats.get(chatId)?.topic ?? topic,
          ...(result.id !== undefined ? { id: result.id } : {}),
        });
      }),
  );

  server.registerTool(
    "wired_moderate",
    {
      title: "Moderation and broadcast",
      description:
        "Privileged actions. action=broadcast sends a server-wide BROADCAST message (needs broadcast privilege). action=kick kicks user_id with a reason (KICK, needs kick-users). action=ban bans user_id's address with a reason (BAN, needs ban-users; one address or IPv6 /64 can hit other users). Target cannot-be-kicked gives error 515. With monitor capability the result reports banned=true/false; banned=false means the target shared your address, so nobody was banned and only that session was disconnected.",
      inputSchema: {
        action: z.enum(["broadcast", "kick", "ban"]).describe("Moderation action"),
        message: z.string().min(1).describe("Broadcast text or kick/ban reason"),
        user_id: z.number().int().positive().optional().describe("Target user id for kick/ban"),
      },
      annotations: { destructiveHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, args.action === "broadcast" ? "write" : "delete", `wired_moderate.${args.action}`);
        await ensureReady(client, extra as ExtraLike);
        const message = prepareText(client, args.message, "message");
        if (args.action === "broadcast") {
          await client.fence("BROADCAST", [message]);
          return jsonResult({ accepted: true, action: "broadcast" });
        }
        const userId = needInt(args.user_id, "user_id", args.action);
        if (args.action === "ban") {
          const result = await client.ban(userId, message);
          return jsonResult({
            accepted: true,
            action: "ban",
            user_id: userId,
            ...(result.banned !== undefined ? { banned: result.banned } : {}),
            ...(result.banned === false
              ? { note: "Nobody was banned: the target shares your address (or IPv6 /64), so only that session was disconnected." }
              : {}),
          });
        }
        await client.fence("KICK", [String(userId), message]);
        return jsonResult({ accepted: true, action: "kick", user_id: userId });
      }),
  );

  server.registerTool(
    "wired_list",
    {
      title: "List remote directory",
      description: "List files and folders at a server path (LIST/410/411). Includes type (file/directory/uploads/dropbox), size, created/modified times and free bytes for uploads.",
      inputSchema: {
        path: z.string().min(1).describe("Remote directory path, e.g. / or /pub"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        const result = await client.list(validateRemotePath(args.path));
        return jsonResult(result);
      }),
  );

  server.registerTool(
    "wired_search",
    {
      title: "Search remote files",
      description: "Search the server's files for names containing query (SEARCH/420/421).",
      inputSchema: {
        query: z.string().min(1).describe("Filename substring to search for"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        const entries = await client.search(args.query);
        return jsonResult({ query: args.query, entries });
      }),
  );

  server.registerTool(
    "wired_stat",
    {
      title: "Stat remote file",
      description: "Get file/folder information for a path (STAT/402): type, size, created/modified, Wired checksum (SHA-1 of first 1 MiB for files) and comment.",
      inputSchema: {
        path: z.string().min(1).describe("Remote path"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        return jsonResult(await client.stat(validateRemotePath(args.path)));
      }),
  );

  server.registerTool(
    "wired_download",
    {
      title: "Download remote file",
      description:
        "Download a remote file to the local sandbox root via GET + TLS transfer connection. Resumes from an existing <dest>.part when it is >= 1 MiB and its first-1MiB checksum matches; smaller/invalid partials restart. Saves atomically on completion and verifies size + checksum. dest is relative to the configured local root (or absolute inside it); defaults to the remote basename. Existing final files require overwrite=true. Supports MCP progress and cancellation; partials remain for resume.",
      inputSchema: {
        path: z.string().min(1).describe("Remote file path"),
        dest: z.string().optional().describe("Local destination path inside the local root; defaults to remote basename"),
        overwrite: z.boolean().optional().describe("Replace an existing local file (default false)"),
        restart: z.boolean().optional().describe("Ignore/restart from an existing partial file"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        const remotePath = validateRemotePath(args.path);
        const result = await downloadFile(client, sandbox, {
          path: remotePath,
          dest: validateRemoteFilePath(args.dest, remotePath),
          overwrite: args.overwrite,
          restart: args.restart,
          signal: extra.signal,
          onProgress: progressForExtra(extra as ExtraLike),
        });
        return jsonResult(result);
      }),
  );

  server.registerTool(
    "wired_upload",
    {
      title: "Upload local file",
      description:
        "Upload a local file from the configured local root to the server via PUT + TLS transfer connection. Sends size and Wired checksum (SHA-1 of first 1 MiB), resumes at the server-provided offset, waits for completion, then verifies the remote STAT (size and checksum). Refuses to overwrite an existing file (server returns 521). Supports MCP progress and cancellation; server partial stays resumable.",
      inputSchema: {
        local_path: z.string().min(1).describe("Local file path inside the configured local root"),
        remote_path: z.string().min(1).describe("Remote destination path (including filename)"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_upload");
        await ensureReady(client, extra as ExtraLike);
        const result = await uploadFile(client, sandbox, {
          localPath: args.local_path,
          remotePath: validateRemotePath(args.remote_path),
          signal: extra.signal,
          onProgress: progressForExtra(extra as ExtraLike),
        });
        return jsonResult(result);
      }),
  );

  server.registerTool(
    "wired_folder",
    {
      title: "Create remote folder",
      description: "Create a folder at a server path (FOLDER). Success is fenced by PING; server errors (516/520/521) are returned.",
      inputSchema: {
        path: z.string().min(1).describe("Remote folder path to create"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_folder");
        await ensureReady(client, extra as ExtraLike);
        const path = validateRemotePath(args.path);
        await client.fence("FOLDER", [path]);
        return jsonResult({ accepted: true, path });
      }),
  );

  server.registerTool(
    "wired_delete",
    {
      title: "Delete remote file or folder",
      description: "Recursively delete a remote file or folder (DELETE). Refuses the server root '/'. Requires delete-files privilege. Success is fenced by PING.",
      inputSchema: {
        path: z.string().min(1).describe("Remote path to delete"),
      },
      annotations: { destructiveHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "delete", "wired_delete");
        await ensureReady(client, extra as ExtraLike);
        const path = validateRemotePath(args.path);
        if (path === "/") throw new WiredError("INVALID_ARGUMENT", "Refusing to delete the server root");
        await client.fence("DELETE", [path]);
        return jsonResult({ accepted: true, path });
      }),
  );

  server.registerTool(
    "wired_move",
    {
      title: "Move remote file or folder",
      description: "Move a remote file or folder from one path to another (MOVE). Refuses the server root. Success is fenced by PING.",
      inputSchema: {
        from: z.string().min(1).describe("Current remote path"),
        to: z.string().min(1).describe("New remote path"),
      },
      annotations: { destructiveHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_move");
        await ensureReady(client, extra as ExtraLike);
        const from = validateRemotePath(args.from);
        const to = validateRemotePath(args.to);
        if (from === "/" || to === "/") throw new WiredError("INVALID_ARGUMENT", "Refusing to move the server root");
        await client.fence("MOVE", [from, to]);
        return jsonResult({ accepted: true, from, to });
      }),
  );

  server.registerTool(
    "wired_comment",
    {
      title: "Set remote comment",
      description: "Set or clear the comment on a remote file/folder (COMMENT). Requires alter-files privilege. Success is fenced by PING.",
      inputSchema: {
        path: z.string().min(1).describe("Remote path"),
        comment: z.string().describe("Comment text; empty clears it"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_comment");
        await ensureReady(client, extra as ExtraLike);
        const path = validateRemotePath(args.path);
        const comment = prepareText(client, args.comment, "comment", { allowEmpty: true });
        await client.fence("COMMENT", [path, comment]);
        return jsonResult({ accepted: true, path, comment });
      }),
  );

  server.registerTool(
    "wired_type",
    {
      title: "Set remote folder type",
      description: "Set the folder type for a remote path (TYPE): 1=directory, 2=uploads directory, 3=dropbox directory. Requires alter-files. Refuses the root. Success is fenced by PING.",
      inputSchema: {
        path: z.string().min(1).describe("Remote folder path"),
        type: z.union([z.literal(1), z.literal(2), z.literal(3)]).describe("Folder type: 1 directory, 2 uploads, 3 dropbox"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_type");
        await ensureReady(client, extra as ExtraLike);
        const path = validateRemotePath(args.path);
        if (path === "/") throw new WiredError("INVALID_ARGUMENT", "Refusing to change the server root type");
        await client.fence("TYPE", [path, String(args.type)]);
        return jsonResult({ accepted: true, path, type: args.type, type_name: FILE_TYPE_NAMES[args.type] });
      }),
  );

  server.registerTool(
    "wired_news",
    {
      title: "Server news",
      description: "News operations: action=list fetches all news posts (NEWS/320/321); action=post posts a new item (POST, needs post-news); action=clear empties the news (CLEARNEWS, needs clear-news).",
      inputSchema: {
        action: z.enum(["list", "post", "clear"]).optional().describe("Operation (default list)"),
        message: z.string().optional().describe("News text for action=post"),
      },
      annotations: { destructiveHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        const action = args.action ?? "list";
        if (action === "list") {
          const items = await client.news();
          return jsonResult({ items });
        }
        if (action === "post") {
          requirePermission(client, "write", "wired_news.post");
          const rawMessage = needString(args.message, "message", "post");
          const message = prepareText(client, rawMessage, "message");
          await client.fence("POST", [message]);
          return jsonResult({ accepted: true, action: "post" });
        }
        requirePermission(client, "delete", "wired_news.clear");
        await client.fence("CLEARNEWS", []);
        return jsonResult({ accepted: true, action: "clear" });
      }),
  );

  server.registerTool(
    "wired_accounts",
    {
      title: "Account administration",
      description:
        "User/group account management. Actions: list_users (USERS), list_groups (GROUPS), read_user (READUSER), read_group (READGROUP), create_user (CREATEUSER), edit_user (EDITUSER), delete_user (DELETEUSER), create_group (CREATEGROUP), edit_group (EDITGROUP), delete_group (DELETEGROUP). Privileges are named fields; omitted privileges on edit keep existing values (merged from READ*), omitted on create default to false/0. On Wired 1.2 rights optionally patches named rights: true sets 1, false sets 0, null derives again (only sent rights are changed). delete_entries=true (DELETEUSER entries=1) requires change capability and deletes entries/place. password is plaintext and hashed client-side to the Wired SHA-1 token; omitted keeps existing on edit, empty string clears it; never logged/returned. Requires appropriate account privileges; writing/rights changes need WIRED_ALLOW_RIGHTS=1 and account deletion also needs WIRED_ALLOW_DELETE=1.",
      inputSchema: {
        action: z
          .enum([
            "list_users",
            "list_groups",
            "read_user",
            "read_group",
            "create_user",
            "edit_user",
            "delete_user",
            "create_group",
            "edit_group",
            "delete_group",
          ])
          .describe("Account operation"),
        name: z.string().optional().describe("Account name"),
        password: z.string().optional().describe("Plaintext password for create/edit; empty clears on edit; omit to keep on edit"),
        group: z.string().optional().describe("Group name for user account (empty string = no group)"),
        privileges: z.object(privilegePatchShape).optional().describe("Privilege fields to set"),
        rights: z.record(z.string(), z.union([z.boolean(), z.null()])).optional().describe("Named rights patch: true=1, false=0, null=derive again; Wired 1.2 rights capability"),
        delete_entries: z.boolean().optional().describe("For delete_user: also delete entries (Wired 1.2 change capability)"),
      },
      annotations: { destructiveHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        const action = args.action;
        const needsRights = ["create_user", "edit_user", "delete_user", "create_group", "edit_group", "delete_group"].includes(action);
        if (needsRights) requirePermission(client, "rights", `wired_accounts.${action}`);
        if (action === "delete_user" || action === "delete_group") {
          requirePermission(client, "delete", `wired_accounts.${action}`);
        }
        await ensureReady(client, extra as ExtraLike);
        const rightsAttributes = (): Array<[string, string]> => {
          if (args.rights === undefined) return [];
          if (!client.hasCapability("rights")) {
            throw new WiredError("CAPABILITY_UNAVAILABLE", "Server did not grant Wired 1.2 rights capability");
          }
          const encoded = encodeRightsChanges(args.rights);
          return encoded !== undefined ? [["rights", encoded]] : [];
        };
        switch (action) {
          case "list_users":
            return jsonResult({ users: await client.userNames() });
          case "list_groups":
            return jsonResult({ groups: await client.groupNames() });
          case "read_user": {
            const name = needString(args.name, "name", action);
            const account = await client.readUser(name);
            return jsonResult(describeAccount(account));
          }
          case "read_group": {
            const name = needString(args.name, "name", action);
            const account = await client.readGroup(name);
            return jsonResult({ name: account.name, privileges: account.privileges, ...(account.rights ? { rights: account.rights } : {}) });
          }
          case "create_user": {
            const name = needString(args.name, "name", action);
            if (!name) throw new WiredError("INVALID_ARGUMENT", "name must not be empty");
            const privileges = mergePrivileges(emptyPrivileges(), args.privileges ?? {});
            const passwordField = args.password ? passwordToken(args.password) : "";
            const group = args.group ?? "";
            const wire = [name, passwordField, group, ...encodePrivileges(privileges)];
            const attributes = rightsAttributes();
            encodeCommand("CREATEUSER", wire);
            await client.fence("CREATEUSER", wire, attributes);
            return jsonResult({
              accepted: true,
              action,
              name,
              group,
              password_set: passwordField !== "",
              privileges,
              ...(args.rights !== undefined ? { rights_changes: args.rights } : {}),
            });
          }
          case "edit_user": {
            const name = needString(args.name, "name", action);
            const existing = await client.readUser(name);
            const privileges = mergePrivileges(existing.privileges, args.privileges ?? {});
            const passwordField = args.password === undefined ? existing.password : passwordToken(args.password);
            const group = args.group === undefined ? existing.group : args.group;
            const wire = [name, passwordField, group, ...encodePrivileges(privileges)];
            const attributes = rightsAttributes();
            encodeCommand("EDITUSER", wire);
            await client.fence("EDITUSER", wire, attributes);
            return jsonResult({
              accepted: true,
              action,
              name,
              group,
              password_changed: args.password !== undefined,
              password_set: passwordField !== "",
              privileges,
              ...(args.rights !== undefined ? { rights_changes: args.rights } : {}),
            });
          }
          case "delete_user": {
            const name = needString(args.name, "name", action);
            const attributes: Array<[string, string]> = [];
            if (args.delete_entries) {
              if (!client.hasCapability("change")) {
                throw new WiredError("CAPABILITY_UNAVAILABLE", "Server did not grant Wired 1.2 change capability");
              }
              attributes.push(["entries", "1"]);
            }
            await client.fence("DELETEUSER", [name], attributes.length > 0 ? attributes : undefined);
            return jsonResult({ accepted: true, action, name, ...(args.delete_entries ? { entries_deleted: true } : {}) });
          }
          case "create_group": {
            const name = needString(args.name, "name", action);
            if (!name) throw new WiredError("INVALID_ARGUMENT", "name must not be empty");
            const privileges = mergePrivileges(emptyPrivileges(), args.privileges ?? {});
            const wire = [name, ...encodePrivileges(privileges)];
            const attributes = rightsAttributes();
            encodeCommand("CREATEGROUP", wire);
            await client.fence("CREATEGROUP", wire, attributes);
            return jsonResult({ accepted: true, action, name, privileges, ...(args.rights !== undefined ? { rights_changes: args.rights } : {}) });
          }
          case "edit_group": {
            const name = needString(args.name, "name", action);
            const existing = await client.readGroup(name);
            const privileges = mergePrivileges(existing.privileges, args.privileges ?? {});
            const wire = [name, ...encodePrivileges(privileges)];
            const attributes = rightsAttributes();
            encodeCommand("EDITGROUP", wire);
            await client.fence("EDITGROUP", wire, attributes);
            return jsonResult({ accepted: true, action, name, privileges, ...(args.rights !== undefined ? { rights_changes: args.rights } : {}) });
          }
          case "delete_group": {
            const name = needString(args.name, "name", action);
            await client.fence("DELETEGROUP", [name]);
            return jsonResult({ accepted: true, action, name });
          }
        }
      }),
  );
}

