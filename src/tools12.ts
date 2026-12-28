import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { prepareText, requirePermission, styleAttributes } from "./access.ts";
import type { WiredClient } from "./client.ts";
import type { OutgoingAttribute } from "./encoding.ts";
import { WiredError, outcomeUnknownPayload, serializeError } from "./errors.ts";
import { encodeAccessGrants, normalizeConversationRef, normalizeId64Input } from "./protocol.ts";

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
  if (outcome) {
    return {
      content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }],
    };
  }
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

const idInput = z.union([z.string().min(1), z.number().int().positive()]);

const accessGrantInput = z.object({
  kind: z.enum(["user", "group"]),
  name: z.string().min(1),
  read: z.union([z.boolean(), z.null()]).optional(),
  topics: z.union([z.boolean(), z.null()]).optional(),
  replies: z.union([z.boolean(), z.null()]).optional(),
});

function buildStyleAttributes(
  client: WiredClient,
  text: string,
  style: string | undefined,
): OutgoingAttribute[] {
  return styleAttributes(client, text, style);
}

export function registerProtocol12Tools(server: McpServer, client: WiredClient): void {
  server.registerTool(
    "wired_entries",
    {
      title: "Wired 1.2 entries and markers",
      description:
        "Read Wired 1.2 stored entries or read markers. action=list (ENTRIES): conversation is c1 (public chat), b<id> (board topics), or t<id> (topic entries/replies); optional after, before, limit (1-200), sort=last (boards only). Returns entries with id64 strings, style ranges, replies/last/unread when present, and more. action=markers (MARKERS): read markers for public chat and readable boards; members only. Requires Wired 1.2 entries capability.",
      inputSchema: {
        action: z.enum(["list", "markers"]).describe("Read operation"),
        conversation: z.string().optional().describe("Conversation reference: c1, b<id>, or t<id>"),
        after: z.string().optional().describe("Only entries with id higher than this (ID64 or 0)"),
        before: z.string().optional().describe("Only entries with id lower than this (ID64)"),
        limit: z.number().int().min(1).max(200).optional().describe("Maximum entries (default server 50)"),
        sort: z.enum(["last"]).optional().describe("For boards: sort topics by latest entry"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        if (args.action === "markers") {
          return jsonResult({ markers: await client.markers() });
        }
        const conversation = normalizeConversationRef(needString(args.conversation, "conversation", "list"));
        const result = await client.entries(conversation, {
          after: args.after,
          before: args.before,
          limit: args.limit,
          sort: args.sort,
        });
        return jsonResult(result);
      }),
  );

  server.registerTool(
    "wired_seen",
    {
      title: "Set Wired 1.2 read marker",
      description:
        "Set the read marker of a conversation to an entry id (SEEN, Wired 1.2 entries capability). Public chat c1, board b<id>, or topic t<id>. Requires WIRED_ALLOW_WRITE=1; members only.",
      inputSchema: {
        conversation: z.string().min(1).describe("Conversation reference: c1, b<id>, or t<id>"),
        id: idInput.describe("Entry id64 to mark read, or 0"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_seen");
        await ensureReady(client, extra as ExtraLike);
        await client.seen(args.conversation, args.id);
        return jsonResult({ accepted: true, conversation: normalizeConversationRef(args.conversation), id: String(args.id) });
      }),
  );

  server.registerTool(
    "wired_entry_edit",
    {
      title: "Edit Wired 1.2 entry",
      description:
        "Replace the text and formatting of your own entry (EDIT, Wired 1.2 change capability). Wired 2.1 allows multiline text; text may be empty when the entry still has a picture. On boards title changes the topic title (empty removes it); style is the formatted-text attribute; absent style removes formatting. Requires WIRED_ALLOW_WRITE=1.",
      inputSchema: {
        id: idInput.describe("Entry id64"),
        text: z.string().describe("Replacement text"),
        title: z.string().optional().describe("Topic title (boards; empty removes)"),
        style: z.string().optional().describe("Style attribute; omitted removes formatting"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_entry_edit");
        await ensureReady(client, extra as ExtraLike);
        const id = needId(args.id, "id", "edit");
        const text = prepareText(client, args.text, "text", { allowEmpty: true });
        const attributes = [
          ...(args.title !== undefined
            ? [["title", prepareText(client, args.title, "title", { kind: "line", allowEmpty: true, maxBytes: 200 })] as OutgoingAttribute]
            : []),
          ...buildStyleAttributes(client, text, args.style),
        ];
        const entry = await client.editEntry(id, text, attributes);
        return jsonResult({ accepted: true, id, ...(entry !== undefined ? { entry } : {}) });
      }),
  );

  server.registerTool(
    "wired_entry_delete",
    {
      title: "Delete Wired 1.2 entry",
      description:
        "Delete an entry (DELETEENTRY, Wired 1.2 change capability). tree=true deletes a board topic and all replies (right moderate). Requires WIRED_ALLOW_DELETE=1. Placeholders remain when replies exist.",
      inputSchema: {
        id: idInput.describe("Entry id64"),
        tree: z.boolean().optional().describe("For a board topic: delete whole tree"),
      },
      annotations: { destructiveHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "delete", "wired_entry_delete");
        await ensureReady(client, extra as ExtraLike);
        const id = needId(args.id, "id", "delete");
        await client.deleteEntry(id, args.tree === true);
        return jsonResult({ accepted: true, id, ...(args.tree ? { tree: true } : {}) });
      }),
  );

  server.registerTool(
    "wired_boards",
    {
      title: "Wired 1.2 boards",
      description:
        "Wired 1.2 boards (needs boards capability). action=list (BOARDS) read. action=create (CREATEBOARD; name required; about, closed, access, bulletin, position); action=edit (EDITBOARD; board_id plus changed attributes name/about/closed/access/bulletin/position/news); action=delete (DELETEBOARD; board_id). access lists accounts/groups and their read/topics/replies boolean values (null clears a value; a grant replaces all three for that account/group). create/edit need WIRED_ALLOW_RIGHTS=1; delete needs WIRED_ALLOW_RIGHTS=1 and WIRED_ALLOW_DELETE=1.",
      inputSchema: {
        action: z.enum(["list", "create", "edit", "delete"]).describe("Board operation"),
        board_id: idInput.optional().describe("Board id64 for edit/delete"),
        name: z.string().optional().describe("Board name (required for create)"),
        about: z.string().optional().describe("Board description"),
        closed: z.boolean().optional().describe("Board readable only by named accounts/groups"),
        access: z.array(accessGrantInput).optional().describe("Per-account/group access grants"),
        bulletin: z.boolean().optional().describe("Mark as bulletin"),
        position: z.number().int().min(0).max(999999999).optional().describe("List position"),
        news: z.boolean().optional().describe("Link/unlink board to Wired 1.1 news (edit only)"),
      },
      annotations: { destructiveHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        if (args.action === "list") {
          return jsonResult({ boards: await client.boards() });
        }
        requirePermission(client, "rights", `wired_boards.${args.action}`);
        if (args.action === "delete") {
          requirePermission(client, "delete", "wired_boards.delete");
          const id = needId(args.board_id, "board_id", "delete");
          await client.deleteBoard(id);
          return jsonResult({ accepted: true, action: "delete", board_id: id });
        }
        const attributes: OutgoingAttribute[] = [];
        if (args.about !== undefined) {
          attributes.push(["about", prepareText(client, args.about, "about", { kind: "line", allowEmpty: true, maxBytes: 1000 })]);
        }
        if (args.closed !== undefined) attributes.push(["closed", args.closed ? "1" : "0"]);
        if (args.access !== undefined) attributes.push(["access", encodeAccessGrants(args.access)]);
        if (args.bulletin !== undefined) attributes.push(["bulletin", args.bulletin ? "1" : "0"]);
        if (args.position !== undefined) attributes.push(["position", String(args.position)]);
        if (args.news !== undefined) attributes.push(["news", args.news ? "1" : "0"]);
        if (args.action === "create") {
          const name = prepareText(client, needString(args.name, "name", "create"), "name", { kind: "line", maxBytes: 100 });
          const result = await client.createBoard(name, attributes);
          return jsonResult({ accepted: true, action: "create", ...result });
        }
        if (args.action !== "edit") {
          throw new WiredError("INVALID_ARGUMENT", "Use wired_board_write to write topics/replies");
        }
        const boardId = needId(args.board_id, "board_id", "edit");
        if (args.name !== undefined) {
          attributes.push(["name", prepareText(client, args.name, "name", { kind: "line", maxBytes: 100 })]);
        }
        const result = await client.editBoard(boardId, attributes);
        return jsonResult({ accepted: true, action: "edit", board_id: boardId, ...result });
      }),
  );

  server.registerTool(
    "wired_board_write",
    {
      title: "Write Wired 1.2 board topic or reply",
      description:
        "Create a topic (conversation b<id>) or reply in a topic (conversation t<id>) with WRITE (Wired 1.2 boards capability). Optional title for a new topic, reply=entry id64 on boards, style formatted text, and multiline text. Text may be empty with picture_ids. Requires WIRED_ALLOW_WRITE=1.",
      inputSchema: {
        conversation: z.string().min(1).describe("b<board_id> for a new topic or t<topic_id> for a reply"),
        text: z.string().describe("Topic/reply text (may be empty with picture_ids)"),
        title: z.string().optional().describe("Topic title (new topic only)"),
        reply: idInput.optional().describe("Entry id64 to answer (defaults to the topic's first entry)"),
        style: z.string().optional().describe("Formatted-text style attribute"),
        picture_ids: z.array(idInput).optional().describe("Picture ids from wired_pictures upload"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_board_write");
        await ensureReady(client, extra as ExtraLike);
        const conversation = normalizeConversationRef(args.conversation);
        if (!conversation.startsWith("b") && !conversation.startsWith("t")) {
          throw new WiredError("INVALID_ARGUMENT", "conversation must be b<id> or t<id>");
        }
        const pictureIds = (args.picture_ids ?? []).map((id) => normalizeId64Input(id, "picture_id"));
        const text = prepareText(client, args.text, "text", { allowEmpty: pictureIds.length > 0 });
        const attributes: OutgoingAttribute[] = [];
        if (args.title !== undefined) {
          attributes.push(["title", prepareText(client, args.title, "title", { kind: "line", maxBytes: 200 })]);
        }
        if (args.reply !== undefined) {
          attributes.push(["reply", normalizeId64Input(args.reply, "reply")]);
        }
        attributes.push(...buildStyleAttributes(client, text, args.style));
        if (pictureIds.length > 0) {
          if (!client.hasCapability("pictures")) {
            throw new WiredError("CAPABILITY_UNAVAILABLE", "Pictures need Wired 1.2 pictures capability");
          }
          attributes.push(["pictures", pictureIds.join("\x1d")]);
        }
        const result = await client.writeBoard(conversation, text, attributes);
        return jsonResult(result);
      }),
  );

  server.registerTool(
    "wired_codes",
    {
      title: "Wired 1.2 invitation codes",
      description:
        "Invitation codes (needs Wired 1.2 account capability). action=list (CODES), action=create (CREATECODE; optional expires date-time and note; returns the code once), action=delete (DELETECODE; code_id). create/delete need WIRED_ALLOW_RIGHTS=1; delete also needs WIRED_ALLOW_DELETE=1.",
      inputSchema: {
        action: z.enum(["list", "create", "delete"]).describe("Invitation code operation"),
        expires: z.string().optional().describe("Expiry date-time for create, e.g. 2027-01-01T00:00:00+01:00"),
        note: z.string().optional().describe("Note (up to 200 bytes) for create"),
        code_id: idInput.optional().describe("Code id64 for delete"),
      },
      annotations: { destructiveHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        if (args.action === "list") {
          return jsonResult({ codes: await client.listCodes() });
        }
        requirePermission(client, "rights", `wired_codes.${args.action}`);
        if (args.action === "create") {
          const note = args.note !== undefined ? prepareText(client, args.note, "note", { kind: "line", allowEmpty: true, maxBytes: 200 }) : undefined;
          return jsonResult({ accepted: true, ...(await client.createCode({ expires: args.expires, note })) });
        }
        requirePermission(client, "delete", "wired_codes.delete");
        const id = needId(args.code_id, "code_id", "delete");
        await client.deleteCode(id);
        return jsonResult({ accepted: true, action: "delete", code_id: id });
      }),
  );

  server.registerTool(
    "wired_register",
    {
      title: "Register Wired 1.2 account",
      description:
        "Create a Wired 1.2 account with REGISTER on a fresh connection before login (needs account capability; server register mode off/invite/open/approval). password is plaintext and hashed client-side; code is required in invite mode; text is an optional introduction for approval mode (waiting=true means an admin must approve). Does not affect the current session. Requires WIRED_ALLOW_WRITE=1.",
      inputSchema: {
        login: z.string().min(1).describe("New account login (1-32 allowed characters)"),
        password: z.string().min(1).describe("Plaintext password; at least 8 characters recommended"),
        code: z.string().optional().describe("Invitation code for invite mode"),
        text: z.string().optional().describe("Optional introduction for account approval (up to 1000 bytes)"),
      },
    },
    async (args) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_register");
        if (!args.password) throw new WiredError("INVALID_ARGUMENT", "password must not be empty");
        const text = args.text !== undefined
          ? prepareText(client, args.text, "text", { allowEmpty: true, maxBytes: 1000 })
          : undefined;
        const result = await client.registerAccount(args.login, args.password, args.code, text);
        return jsonResult(result);
      }),
  );

  server.registerTool(
    "wired_password",
    {
      title: "Change own Wired 1.2 password",
      description:
        "Change your own account password with PASSWORD (needs account capability, member account, change-password right). Both passwords are plaintext in the tool call, hashed client-side, and never returned. Requires WIRED_ALLOW_WRITE=1.",
      inputSchema: {
        old_password: z.string().min(1).describe("Current plaintext password"),
        new_password: z.string().min(1).describe("New plaintext password (8+ characters recommended)"),
      },
    },
    async (args, extra) =>
      runTool(async () => {
        requirePermission(client, "write", "wired_password");
        await ensureReady(client, extra as ExtraLike);
        if (!args.old_password || !args.new_password) throw new WiredError("INVALID_ARGUMENT", "passwords must not be empty");
        await client.changePassword(args.old_password, args.new_password);
        return jsonResult({ accepted: true });
      }),
  );

  server.registerTool(
    "wired_pages",
    {
      title: "Wired 1.2 pages to sysop",
      description:
        "Page the sysop or read/delete stored pages (Wired 1.2 page capability). action=send (PAGE; message up to 1000 bytes; returns stored and active delivery flags), action=list (PAGES), action=delete (DELETEPAGE; page_id; deleting an already gone page succeeds). send needs WIRED_ALLOW_WRITE=1; delete needs WIRED_ALLOW_DELETE=1.",
      inputSchema: {
        action: z.enum(["send", "list", "delete"]).describe("Page operation"),
        message: z.string().optional().describe("Page text for send (up to 1000 bytes)"),
        page_id: idInput.optional().describe("Stored page id64 for delete"),
      },
      annotations: { destructiveHint: true },
    },
    async (args, extra) =>
      runTool(async () => {
        await ensureReady(client, extra as ExtraLike);
        if (args.action === "list") {
          return jsonResult({ pages: await client.listPages() });
        }
        if (args.action === "send") {
          requirePermission(client, "write", "wired_pages.send");
          const message = prepareText(client, needString(args.message, "message", "send"), "message", { maxBytes: 1000 });
          return jsonResult(await client.sendPage(message));
        }
        requirePermission(client, "delete", "wired_pages.delete");
        const id = needId(args.page_id, "page_id", "delete");
        await client.deletePage(id);
        return jsonResult({ accepted: true, action: "delete", page_id: id });
      }),
  );
}
