#!/usr/bin/env bun
/**
 * Live Wired 1.2 (RFC 4 draft 1 / Wired 2.1) MCP test.
 *
 * Usage: WIRED_ENV_FILE=.env2 bun run test:e2e12
 * Requires WIRED_ALLOW_WRITE/DELETE/RIGHTS for the write tests and an account with the
 * corresponding server privileges/rights. Creates a temp account/code/page/entries and
 * removes them; never bans, broadcasts, or changes the admin password.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const suffix = `${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const tempUser = `mcp12-${suffix}`;
const styleText = `style-${suffix}`;
const style = "bold:0,5";
const editedText = `edited-${suffix}`;
const editedStyle = "italic:0,6";

interface RawToolResult {
  content: CallToolResult["content"];
  isError?: boolean;
}

interface Rpc {
  raw(name: string, args?: Record<string, unknown>): Promise<RawToolResult>;
  call<T = Record<string, unknown>>(name: string, args?: Record<string, unknown>, options?: { allowError?: boolean }): Promise<T>;
  close(): Promise<void>;
}

let checks = 0;
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
  checks++;
}
function step(name: string): void {
  process.stdout.write(`[e2e12] ${name}\n`);
}
async function sleep(ms: number): Promise<void> {
  await Bun.sleep(ms);
}
function parse<T>(result: RawToolResult): T {
  const block = result.content.find((entry) => entry.type === "text");
  if (!block || block.type !== "text") return undefined as T;
  try {
    return JSON.parse(block.text) as T;
  } catch {
    return block.text as unknown as T;
  }
}

async function connectRpc(extraEnv: Record<string, string>): Promise<Rpc> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) childEnv[key] = value;
  Object.assign(childEnv, extraEnv);
  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", "src/main.ts"],
    cwd: REPO,
    env: childEnv,
    stderr: "inherit",
  });
  const client = new Client({ name: "wired-mcp-e2e12", version: "1.0.0" });
  await client.connect(transport);
  const raw = async (name: string, args: Record<string, unknown> = {}): Promise<RawToolResult> => {
    const result = (await client.callTool({ name, arguments: args })) as { content?: CallToolResult["content"]; isError?: boolean };
    if (!Array.isArray(result.content)) throw new Error(`${name} returned no content`);
    return { content: result.content, isError: result.isError };
  };
  return {
    raw,
    call: async <T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}, options?: { allowError?: boolean }) => {
      const result = await raw(name, args);
      const data = parse<T>(result);
      if (result.isError && !options?.allowError) throw new Error(`${name} failed: ${JSON.stringify(data)}`);
      if (!result.isError && options?.allowError) throw new Error(`${name} unexpectedly succeeded: ${JSON.stringify(data)}`);
      return data;
    },
    close: async () => {
      try {
        await client.close();
      } catch {
        // best effort
      }
    },
  };
}

async function waitForEvent(
  rpc: Rpc,
  predicate: (event: any) => boolean,
  description: string,
  timeoutMs = 5000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await rpc.call<any>("wired_events", { since: 0, limit: 500, wait_ms: 0 });
    const found = result.events.find(predicate);
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

let rpc: Rpc | undefined;
let viewerRpc: Rpc | undefined;
let viewerRoot: string | undefined;
let tempUserCreated = false;
let entryId: string | undefined;
let codeId: string | undefined;
let pageId: string | undefined;
let boardId: string | undefined;
let rootDir: string | undefined;

try {
  rootDir = await mkdtemp(path.join(tmpdir(), "wired-e2e12-"));
  rpc = await connectRpc({ WIRED_LOCAL_ROOT: rootDir });
  step("status/negotiation");
  const status = await rpc.call<any>("wired_status", { refresh: true });
  check(status.connection.state === "ready", "not ready");
  check(status.protocol?.version === "1.2" && status.protocol.extended === true, "Wired 1.2 was not negotiated");
  for (const required of ["entries", "style", "change", "rights", "account", "page", "transfers"]) {
    check(status.protocol.capabilities[required] !== undefined, `missing capability ${required}`);
  }
  check(Array.isArray(status.rights?.effective) && status.rights.effective.includes("style-text"), "admin lacks style-text right");

  step("entries/style/edit/delete");
  const sent = await rpc.call<any>("wired_send", { chat_id: 1, message: styleText, style });
  check(typeof sent.id === "string" && /^[1-9]\d{0,18}$/.test(sent.id), "SAY did not return 64-bit entry id");
  entryId = sent.id;
  const chatEvent = await waitForEvent(
    rpc,
    (event) => event.type === "chat" && event.id === entryId && event.message === styleText,
    "instrumented chat event",
  );
  check(chatEvent.style === style, "chat event style mismatch");
  check(chatEvent.style_ranges?.[0]?.kind === "bold", "parsed style_ranges missing bold");

  const listed = await rpc.call<any>("wired_entries", { action: "list", conversation: "c1", limit: 100 });
  const found = listed.entries.find((entry: any) => entry.id === entryId);
  check(found && found.text === styleText && found.style === style && found.type === "say", "ENTRIES does not contain styled say entry");
  check(typeof found.time === "string" && typeof found.member === "boolean", "entry time/member missing");

  const markers = await rpc.call<any>("wired_entries", { action: "markers" });
  check(markers.markers.some((marker: any) => marker.conversation === "c1"), "MARKERS lacks public chat marker");
  await rpc.call("wired_seen", { conversation: "c1", id: entryId });

  const edited = await rpc.call<any>("wired_entry_edit", { id: entryId, text: editedText, style: editedStyle });
  check(edited.accepted === true, "EDIT not accepted");
  const editedEvent = await waitForEvent(
    rpc,
    (event) => event.type === "entry_changed" && event.entry?.id === entryId && event.entry?.text === editedText,
    "entry_changed for edit",
  );
  check(editedEvent.entry.edited !== undefined && editedEvent.entry.style === editedStyle, "edit attributes missing");
  const afterEdit = await rpc.call<any>("wired_entries", { action: "list", conversation: "c1", limit: 100 });
  check(afterEdit.entries.find((entry: any) => entry.id === entryId)?.text === editedText, "ENTRIES did not show edit");

  const invalidStyle = await rpc.call<any>("wired_send", { chat_id: 1, message: "bad", style: "bold:0,99" }, { allowError: true });
  check(Number(invalidStyle.error?.server_code) === 542, "invalid style was not refused with 542");

  await rpc.call("wired_entry_delete", { id: entryId });
  const removed = await waitForEvent(
    rpc,
    (event) => event.type === "entry_removed" && event.id === entryId && event.conversation === "c1",
    "entry_removed",
  );
  check(removed.id === entryId, "removal id mismatch");
  entryId = undefined;

  step("rights/accounts");
  await rpc.call("wired_accounts", {
    action: "create_user",
    name: tempUser,
    password: `pw-${suffix}`,
    rights: { "style-text": false, "page-sysop": true, "answer-pages": true },
  });
  tempUserCreated = true;
  let account = await rpc.call<any>("wired_accounts", { action: "read_user", name: tempUser });
  check(account.rights?.settings?.["style-text"] === false && account.rights?.settings?.["page-sysop"] === true, "rights settings mismatch");
  check(!account.rights.effective.includes("style-text") && account.rights.effective.includes("page-sysop"), "effective rights mismatch");
  await rpc.call("wired_accounts", { action: "edit_user", name: tempUser, rights: { "style-text": null } });
  account = await rpc.call<any>("wired_accounts", { action: "read_user", name: tempUser });
  check(account.rights.effective.includes("style-text"), "derived right did not restore effective style-text");
  check(account.rights.effective.includes("answer-pages"), "temp account lacks answer-pages right");

  step("codes/pages/password/register");
  const registerMode = status.protocol.parameters.register;
  if (registerMode === "off") {
    const refusedCreate = await rpc.call<any>("wired_codes", { action: "create", note: `note-${suffix}` }, { allowError: true });
    check(Number(refusedCreate.error?.server_code) === 544, "CREATECODE was not refused with 544 in off mode");
    const refused = await rpc.call<any>("wired_register", { login: `mcp12r-${suffix}`, password: "registration-password" }, { allowError: true });
    check(Number(refused.error?.server_code) === 544, "REGISTER was not refused with 544 in off mode");
  } else {
    const createdCode = await rpc.call<any>("wired_codes", { action: "create", note: `note-${suffix}` });
    check(typeof createdCode.id === "string" && typeof createdCode.code === "string" && createdCode.code.length === 16, "CREATECODE response invalid");
    codeId = createdCode.id;
    const codes = await rpc.call<any>("wired_codes", { action: "list" });
    check(codes.codes.some((code: any) => code.id === codeId && code.note === `note-${suffix}`), "code not listed");
    await rpc.call("wired_codes", { action: "delete", code_id: codeId });
    codeId = undefined;
    const codesAfter = await rpc.call<any>("wired_codes", { action: "list" });
    check(!codesAfter.codes.some((code: any) => code.id === createdCode.id), "code still listed after delete");
  }

  const wrongPassword = await rpc.call<any>("wired_password", { old_password: `wrong-${suffix}`, new_password: `new-${suffix}` }, { allowError: true });
  check(Number(wrongPassword.error?.server_code) === 510 || Number(wrongPassword.error?.server_code) === 541, "wrong old password was not refused");

  const pages = await rpc.call<any>("wired_pages", { action: "list" });
  check(Array.isArray(pages.pages), "PAGES invalid");
  viewerRoot = await mkdtemp(path.join(tmpdir(), "wired-e2e12-viewer-"));
  viewerRpc = await connectRpc({
    WIRED_LOCAL_ROOT: viewerRoot,
    WIRED_USERNAME: tempUser,
    WIRED_PASSWORD: `pw-${suffix}`,
  });
  const viewerStatus = await viewerRpc.call<any>("wired_status", { refresh: true });
  check(viewerStatus.connection.state === "ready" && viewerStatus.self?.login === tempUser, "page sender not ready");
  check(Array.isArray(viewerStatus.rights?.effective) && viewerStatus.rights.effective.includes("page-sysop"), "page sender lacks page-sysop");
  check(viewerStatus.rights.effective.includes("answer-pages"), "page sender lacks answer-pages");

  // Send from the fresh temp account; the admin session is an online answer-pages recipient.
  const pageMessage = `page-${suffix}`;
  const pageSent = await viewerRpc.call<any>("wired_pages", { action: "send", message: pageMessage });
  check(pageSent.accepted === true && pageSent.stored === true, "PAGE was not stored");
  check(pageSent.active === true, "PAGE was not marked active while an answer-pages user was online");
  const pageEvent = await waitForEvent(
    rpc,
    (event) => event.type === "private_message" && event.page === true && event.id !== undefined && event.message === pageMessage,
    "305 page with stored id",
  );
  const storedPageId = pageEvent.id as string;
  check(typeof storedPageId === "string" && /^[1-9]\d{0,18}$/.test(storedPageId), "305 page id is not an id64");
  pageId = storedPageId;
  const viewerPages = await viewerRpc.call<any>("wired_pages", { action: "list" });
  check(viewerPages.pages.some((item: any) => item.id === storedPageId && item.message === pageMessage), "PAGES does not list stored page");
  const listedPages = await rpc.call<any>("wired_pages", { action: "list" });
  check(listedPages.pages.some((item: any) => item.id === storedPageId && item.message === pageMessage), "PAGE delivered as 305 was not stored");
  await rpc.call("wired_pages", { action: "delete", page_id: storedPageId });
  pageId = undefined;
  const listedAfterDelete = await rpc.call<any>("wired_pages", { action: "list" });
  check(!listedAfterDelete.pages.some((item: any) => item.id === storedPageId), "page still listed after delete");
  const deleteAgain = await rpc.call<any>("wired_pages", { action: "delete", page_id: storedPageId });
  check(deleteAgain.accepted === true, "deleting an already gone page was not treated as success");
  await viewerRpc.close();
  viewerRpc = undefined;

  step("boards (only when granted by server)");
  if (status.protocol.capabilities.boards !== undefined) {
    const createdBoard = await rpc.call<any>("wired_boards", {
      action: "create",
      name: `Board ${suffix}`,
      about: "integration board",
      closed: true,
      access: [{ kind: "user", name: tempUser, read: true, topics: true, replies: true }],
    });
    check(typeof createdBoard.id === "string", "CREATEBOARD lacks id");
    boardId = createdBoard.id;
    const boards = await rpc.call<any>("wired_boards", { action: "list" });
    check(boards.boards.some((board: any) => board.id === boardId && board.name === `Board ${suffix}`), "board not listed");
    const topicText = `topic-${suffix}`;
    const topic = await rpc.call<any>("wired_board_write", { conversation: `b${boardId}`, text: topicText, title: "Title" });
    check(typeof topic.id === "string" && topic.entry?.title === "Title", "WRITE topic failed");
    const reply = await rpc.call<any>("wired_board_write", { conversation: `t${topic.id}`, text: `reply-${suffix}` });
    check(typeof reply.id === "string" && reply.entry?.reply === topic.id, "WRITE reply failed");
    const topicEntries = await rpc.call<any>("wired_entries", { action: "list", conversation: `t${topic.id}`, limit: 50 });
    check(topicEntries.entries.some((entry: any) => entry.id === topic.id), "topic entry not listed");
    check(topicEntries.entries.some((entry: any) => entry.id === reply.id && entry.reply === topic.id), "reply not listed");
    const boardList = await rpc.call<any>("wired_entries", { action: "list", conversation: `b${boardId}`, limit: 50 });
    check(boardList.entries.some((entry: any) => entry.id === topic.id), "board topic not listed");
    await rpc.call("wired_entry_edit", { id: topic.id, text: topicText, title: "Changed" });
    await rpc.call("wired_entry_delete", { id: topic.id, tree: true });
    await rpc.call("wired_boards", { action: "delete", board_id: boardId });
    boardId = undefined;
  } else {
    process.stdout.write("[e2e12] note: server did not grant boards capability; board workflow skipped\n");
  }

  step("cleanup");
  if (tempUserCreated) {
    await rpc.call("wired_accounts", { action: "delete_user", name: tempUser });
    tempUserCreated = false;
  }
  process.stdout.write(`[e2e12] PASS (${checks} assertions)\n`);
} catch (error) {
  process.stderr.write(`[e2e12] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (viewerRpc) {
    try {
      await viewerRpc.close();
    } catch {}
  }
  if (rpc) {
    try {
      if (entryId) await rpc.call("wired_entry_delete", { id: entryId }, { allowError: true });
    } catch {}
    try {
      if (codeId) await rpc.call("wired_codes", { action: "delete", code_id: codeId }, { allowError: true });
    } catch {}
    try {
      if (pageId) await rpc.call("wired_pages", { action: "delete", page_id: pageId }, { allowError: true });
    } catch {}
    try {
      if (boardId) await rpc.call("wired_boards", { action: "delete", board_id: boardId }, { allowError: true });
    } catch {}
    try {
      if (tempUserCreated) await rpc.call("wired_accounts", { action: "delete_user", name: tempUser }, { allowError: true });
    } catch {}
    await rpc.close();
  }
  if (rootDir) await rm(rootDir, { recursive: true, force: true });
  if (viewerRoot) await rm(viewerRoot, { recursive: true, force: true });
}
