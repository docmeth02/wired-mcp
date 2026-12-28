import { readFile, writeFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { prepareText, requirePermission } from "./access.ts";
import { guessMimeType } from "./checksum.ts";
import type { WiredClient } from "./client.ts";
import type { OutgoingAttribute } from "./encoding.ts";
import { outcomeUnknownPayload, serializeError, WiredError } from "./errors.ts";
import type { LocalSandbox } from "./local-files.ts";
import { neutralPictureName } from "./pictures.ts";
import { normalizeId64Input } from "./protocol.ts";
import { isValidLinkAddress } from "./style.ts";

type ExtraLike = {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: unknown) => Promise<void>;
};

function jsonResult(data: unknown, extraContent: CallToolResult["content"] = []): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }, ...extraContent],
  };
}

function errorResult(error: unknown): CallToolResult {
  const outcome = outcomeUnknownPayload(error);
  if (outcome) return { content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }] };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: serializeError(error) }, null, 2) }],
  };
}

async function runTool(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    return errorResult(error);
  }
}

async function ensureReady(client: WiredClient, extra: ExtraLike | undefined, timeoutMs = 15000): Promise<void> {
  await client.waitUntilReady(timeoutMs, extra?.signal);
}

function needString(value: string | undefined, name: string, action: string): string {
  if (value === undefined) throw new WiredError("INVALID_ARGUMENT", `${name} is required for action ${action}`);
  return value;
}

function needId(value: string | number | undefined, name: string, action: string): string {
  if (value === undefined) throw new WiredError("INVALID_ARGUMENT", `${name} is required for action ${action}`);
  return normalizeId64Input(value, name);
}

function imageBlock(data: Buffer): CallToolResult["content"][number] | undefined {
  const mime = guessMimeType(data);
  if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime)) {
    return { type: "image", data: data.toString("base64"), mimeType: mime };
  }
  return undefined;
}

const idInput = z.union([z.string().min(1), z.number().int().positive()]);
const linkInput = z.object({ name: z.string().min(1), address: z.string().min(1) });

export function registerProtocol6Tools(server: McpServer, client: WiredClient, sandbox: LocalSandbox): void {
  server.registerTool(
    "wired_reactions",
    {
      title: "Wired 1.2 reactions",
      description:
        "Add, remove or list reactions on Wired 1.2 entries (change capability version 2). action=list (REACTIONS) lists who reacted; action=add/remove (REACT) changes your reaction. add/remove need WIRED_ALLOW_WRITE=1; list is read-only.",
      inputSchema: {
        action: z.enum(["list", "add", "remove"]).describe("Reaction operation"),
        entry_id: idInput.describe("Entry id64 (public chat or board)"),
        emoji: z.string().min(1).optional().describe("Single emoji for add/remove (up to 64 UTF-8 bytes)"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        const id = normalizeId64Input(args.entry_id, "entry_id");
        if (args.action === "list") {
          return jsonResult({ entry_id: id, reactions: await client.reactions(id) });
        }
        requirePermission(client, "write", `wired_reactions.${args.action}`);
        const emoji = needString(args.emoji, "emoji", args.action);
        if (Buffer.byteLength(emoji, "utf8") > 64) {
          throw new WiredError("INVALID_ARGUMENT", "emoji must be at most 64 UTF-8 bytes");
        }
        if (emoji.includes("\n") || emoji.includes("\r") || emoji.includes(" ")) {
          throw new WiredError("INVALID_ARGUMENT", "emoji must be a single emoji without whitespace");
        }
        await client.react(id, emoji, args.action === "add");
        return jsonResult({ accepted: true, entry_id: id, emoji, add: args.action === "add" });
      }),
  );

  server.registerTool(
    "wired_user_profile",
    {
      title: "Wired 1.2 user profile",
      description:
        "Read or edit Wired 1.2 member profiles (profile capability). action=get (PROFILE login) returns profile text/style/links/since/seen/hidden and includes the profile image as image content when present. action=set (SETPROFILE) changes your own profile: text/style (text max 8192 bytes), links (up to 5), image_path inside the local root or clear_image, hidden. Omitted fields stay unchanged; empty text/links remove them. set needs WIRED_ALLOW_WRITE=1.",
      inputSchema: {
        action: z.enum(["get", "set"]).describe("Profile operation"),
        login: z.string().min(1).optional().describe("Member login for get"),
        text: z.string().optional().describe("Profile text for set; empty removes it"),
        style: z.string().optional().describe("formatted-text style attribute for set; empty removes it"),
        links: z.array(linkInput).max(5).optional().describe("Profile links for set; empty removes them"),
        image_path: z.string().optional().describe("Local PNG/JPEG path inside local root for set"),
        clear_image: z.boolean().optional().describe("Remove profile image for set"),
        hidden: z.boolean().optional().describe("Hide from Last Connects for set"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        if (args.action === "get") {
          const login = needString(args.login, "login", "get");
          const profile = await client.getProfile(login);
          const { image_base64, ...metadata } = profile;
          const image = image_base64 ? Buffer.from(image_base64, "base64") : undefined;
          const block = image ? imageBlock(image) : undefined;
          return jsonResult(
            { ...metadata, image_included: block !== undefined },
            block ? [block] : [],
          );
        }
        requirePermission(client, "write", "wired_user_profile.set");
        const attributes: OutgoingAttribute[] = [];
        if (args.text !== undefined) {
          attributes.push(["text", prepareText(client, args.text, "text", { allowEmpty: true, maxBytes: 8192 })]);
        }
        if (args.style !== undefined) {
          if (Buffer.byteLength(args.style, "utf8") > 16384) {
            throw new WiredError("INVALID_ARGUMENT", "style exceeds 16384 bytes");
          }
          attributes.push(["style", args.style]);
        }
        if (args.links !== undefined) {
          if (args.links.length === 0) {
            attributes.push(["links", ""]);
          } else {
            const rows: string[] = [];
            for (const link of args.links) {
              const name = prepareText(client, link.name, "link name", { kind: "line", maxBytes: 200 });
              if (!isValidLinkAddress(link.address)) {
                throw new WiredError("INVALID_ARGUMENT", `Invalid profile link address: ${link.address}`);
              }
              rows.push(`${name}\x1e${link.address}`);
            }
            attributes.push(["links", rows.join("\x1d")]);
          }
        }
        if (args.image_path !== undefined) {
          const file = await sandbox.existingFile(args.image_path);
          const bytes = await readFile(file.realPath);
          if (bytes.length === 0) throw new WiredError("INVALID_ARGUMENT", "Profile image is empty");
          attributes.push(["image", bytes.toString("base64")]);
        } else if (args.clear_image === true) {
          attributes.push(["image", ""]);
        }
        if (args.hidden !== undefined) attributes.push(["hidden", args.hidden ? "1" : "0"]);
        if (attributes.length === 0) {
          throw new WiredError("INVALID_ARGUMENT", "Provide at least one profile field to set");
        }
        await client.setProfile(attributes);
        return jsonResult({ accepted: true, action: "set", fields: attributes.map(([key]) => key) });
      }),
  );

  server.registerTool(
    "wired_connects",
    {
      title: "Wired 1.2 Last Connects",
      description:
        "List recent logins with CONNECTS (profile capability; needs read-connects right). Returns latest first, without addresses; hidden accounts are omitted.",
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional().describe("Maximum records (1-200, default 50)"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        return jsonResult({ connects: await client.connects(args.limit) });
      }),
  );

  server.registerTool(
    "wired_new_files",
    {
      title: "Wired 1.2 new files",
      description:
        "List new files with NEWFILES since a date-time (files capability; no extra right). Returns files with id/found and more; when more=true repeat with the same since and before set to next_before (lowest received id). If since is omitted, uses the member's 201 last login time when available.",
      inputSchema: {
        since: z.string().optional().describe("Date-time (RFC3339) new files are listed from, inclusive; defaults to last login start if available"),
        before: z.string().optional().describe("Only files with lower id (for next page)"),
        limit: z.number().int().min(1).max(1000).optional().describe("Maximum files (1-1000, default 200)"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        const since = args.since ?? client.lastSessionStart;
        if (!since) {
          throw new WiredError("INVALID_ARGUMENT", "since is required when no previous login time is known");
        }
        const result = await client.newFiles(since, { before: args.before, limit: args.limit });
        const lowestId = result.files.length > 0 ? result.files.reduce((min, file) => (file.id.length < min.length || (file.id.length === min.length && file.id < min) ? file.id : min), result.files[0]!.id) : undefined;
        return jsonResult({
          since,
          files: result.files,
          more: result.more,
          ...(result.more && lowestId !== undefined ? { next_before: lowestId } : {}),
        });
      }),
  );

  server.registerTool(
    "wired_applications",
    {
      title: "Wired 1.2 account applications",
      description:
        "List or decide account applications (account capability version 2; needs approve-accounts right). action=list returns APPLICATIONS oldest first; action=decide sets DECIDE login approve=true/false. decide needs WIRED_ALLOW_RIGHTS=1.",
      inputSchema: {
        action: z.enum(["list", "decide"]).describe("Application operation"),
        login: z.string().min(1).optional().describe("Applicant login for decide"),
        approve: z.boolean().optional().describe("true to approve, false to refuse"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        if (args.action === "list") {
          return jsonResult({ applications: await client.listApplications() });
        }
        requirePermission(client, "rights", "wired_applications.decide");
        const login = needString(args.login, "login", "decide");
        if (args.approve === undefined) throw new WiredError("INVALID_ARGUMENT", "approve is required for decide");
        await client.decideApplication(login, args.approve);
        return jsonResult({ accepted: true, action: "decide", login, approve: args.approve });
      }),
  );

  server.registerTool(
    "wired_pictures",
    {
      title: "Wired 1.2 pictures",
      description:
        "Upload or download Wired 1.2 pictures (pictures capability). action=upload reads a local file inside the configured local root, ATTACHes it, transfers and waits for the 404 result, then returns picture_id for wired_send/wired_dm/wired_board_write (use it once within 10 minutes); needs WIRED_ALLOW_WRITE=1. By default upload uses a neutral content-based name such as Picture.jpg; override name only deliberately. action=download fetches a picture, saves it under the local root and returns image content when supported.",
      inputSchema: {
        action: z.enum(["upload", "download"]).describe("Picture operation"),
        local_path: z.string().optional().describe("Local file path inside local root for upload"),
        name: z.string().optional().describe("Upload name; default is neutral Picture.<ext> from detected content"),
        picture_id: idInput.optional().describe("Picture id64 for download"),
        dest: z.string().optional().describe("Local destination path inside local root for download"),
        overwrite: z.boolean().optional().describe("Replace existing local file for download (default false)"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        if (args.action === "upload") {
          requirePermission(client, "write", "wired_pictures.upload");
          const localPath = needString(args.local_path, "local_path", "upload");
          const file = await sandbox.existingFile(localPath);
          const bytes = await readFile(file.realPath);
          const name = args.name ?? neutralPictureName(bytes);
          const result = await client.attachPicture(name, bytes, extra?.signal);
          return jsonResult({ accepted: true, picture_id: result.picture, ...result });
        }
        const id = needId(args.picture_id, "picture_id", "download");
        const result = await client.getPicture(id, extra?.signal);
        const mime = result.picture.type ? `image/${result.picture.type === "jpg" ? "jpeg" : result.picture.type}` : guessMimeType(result.bytes);
        const ext = result.picture.type ?? (mime === "image/jpeg" ? "jpg" : mime.split("/")[1] ?? "bin");
        const destInput = args.dest ?? `picture-${id}.${ext}`;
        const target = await sandbox.downloadTarget(destInput, args.overwrite === true);
        await writeFile(target.finalPath, result.bytes);
        const block = imageBlock(result.bytes);
        return jsonResult(
          {
            picture_id: id,
            path: result.picture.name ?? null,
            mime,
            size: result.bytes.length,
            local_path: target.finalPath,
            relative_path: target.relativePath,
            image_included: block !== undefined,
          },
          block ? [block] : [],
        );
      }),
  );
}
