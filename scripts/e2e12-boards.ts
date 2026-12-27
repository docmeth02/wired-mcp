#!/usr/bin/env bun
/**
 * Live Wired 1.2 nested-board E2E test (RFC 4 sections 7-8).
 *
 * Usage: WIRED_ENV_FILE=.env2 bun run test:e2e12-boards
 * Creates a temp account and a closed board, then removes them. The board has
 * topics with replies nested several levels deep, branches, edits, placeholders,
 * tree deletion, pagination, sorting, markers, and an access revocation.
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
const memberLogin = `mcpb-${suffix}`;
const memberPassword = `pw-${suffix}`;

interface RawToolResult {
  content: CallToolResult["content"];
  isError?: boolean;
}
interface Rpc {
  call<T = Record<string, unknown>>(name: string, args?: Record<string, unknown>, options?: { allowError?: boolean }): Promise<T>;
  close(): Promise<void>;
}

let checks = 0;
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
  checks++;
}
function step(name: string): void {
  process.stdout.write(`[e2e12-boards] ${name}\n`);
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
async function connectRpc(extraEnv: Record<string, string>, cwd = REPO): Promise<Rpc> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) childEnv[key] = value;
  Object.assign(childEnv, extraEnv);
  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", "src/main.ts"],
    cwd,
    env: childEnv,
    stderr: "inherit",
  });
  const client = new Client({ name: "wired-mcp-e2e12-boards", version: "1.0.0" });
  await client.connect(transport);
  return {
    call: async <T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}, options?: { allowError?: boolean }) => {
      const result = (await client.callTool({ name, arguments: args })) as { content?: CallToolResult["content"]; isError?: boolean };
      if (!Array.isArray(result.content)) throw new Error(`${name} returned no content`);
      const data = parse<T>({ content: result.content, isError: result.isError });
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
async function waitForEvent(rpc: Rpc, predicate: (event: any) => boolean, description: string, timeoutMs = 5000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await rpc.call<any>("wired_events", { since: 0, limit: 500, wait_ms: 0 });
    const found = result.events.find(predicate);
    if (found) return found;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
async function serverCode(promise: Promise<any>): Promise<number> {
  const result = await promise;
  return Number(result.error?.server_code);
}

let admin: Rpc | undefined;
let member: Rpc | undefined;
let memberCreated = false;
let boardId: string | undefined;
const roots: string[] = [];

try {
  roots.push(await mkdtemp(path.join(tmpdir(), "wired-e2e12-boards-admin-")));
  roots.push(await mkdtemp(path.join(tmpdir(), "wired-e2e12-boards-member-")));
  admin = await connectRpc({ WIRED_LOCAL_ROOT: roots[0] });
  const status = await admin.call<any>("wired_status", { refresh: true });
  check(status.connection.state === "ready", "admin not ready");
  check(status.protocol?.capabilities?.boards !== undefined, "server did not grant boards capability");
  check(status.rights?.effective?.includes("manage-boards"), "admin lacks manage-boards right");

  step("create closed board and member account");
  await admin.call("wired_accounts", { action: "create_user", name: memberLogin, password: memberPassword });
  memberCreated = true;
  member = await connectRpc({
    WIRED_LOCAL_ROOT: roots[1],
    WIRED_USERNAME: memberLogin,
    WIRED_PASSWORD: memberPassword,
  }, REPO);
  const memberStatus = await member.call<any>("wired_status", { refresh: true });
  check(memberStatus.connection.state === "ready" && memberStatus.protocol.extended === true, "member not ready on 1.2");
  check(memberStatus.self?.login === memberLogin, `member logged in as ${memberStatus.self?.login} instead of ${memberLogin}`);
  check(memberStatus.self?.admin === false, "temp member unexpectedly admin");

  const created = await admin.call<any>("wired_boards", {
    action: "create",
    name: `Nested ${suffix}`,
    about: "nested threads",
    closed: true,
    access: [{ kind: "user", name: memberLogin, read: true, topics: true, replies: true }],
  });
  check(typeof created.id === "string", "CREATEBOARD did not return id");
  boardId = created.id;
  const adminBoard = (await admin.call<any>("wired_boards", { action: "list" })).boards.find((b: any) => b.id === boardId);
  check(adminBoard && adminBoard.name === `Nested ${suffix}` && adminBoard.closed === true, "admin board list missing closed details");
  check(Array.isArray(adminBoard.access) && adminBoard.access.some((g: any) => g.kind === "user" && g.name === memberLogin && g.read === true && g.topics === true && g.replies === true), "admin board access grant mismatch");
  const memberBoard = (await member!.call<any>("wired_boards", { action: "list" })).boards.find((b: any) => b.id === boardId);
  check(memberBoard && memberBoard.write === true && memberBoard.answer === true, "member lacks write/answer on granted board");
  check(memberBoard.closed === undefined && memberBoard.access === undefined, "member received manage-boards-only board attributes");

  step("create topics and deeply nested replies");
  const topicOne = await member!.call<any>("wired_board_write", {
    conversation: `b${boardId}`,
    title: "Root One",
    text: `root one ${suffix}`,
  });
  const t1 = topicOne.id as string;
  check(typeof t1 === "string" && topicOne.entry?.reply === undefined, "topic one missing id");
  const topicTwo = await admin.call<any>("wired_board_write", {
    conversation: `b${boardId}`,
    title: "Root Two",
    text: `root two ${suffix}`,
    style: "bold:0,4",
  });
  const t2 = topicTwo.id as string;
  check(typeof t2 === "string" && topicTwo.entry?.title === "Root Two", "topic two wrong");
  check(topicTwo.entry?.style === "bold:0,4" && topicTwo.entry?.style_ranges?.[0]?.kind === "bold", "topic two style missing");
  await waitForEvent(admin!, (e) => e.type === "entry_added" && e.entry?.id === t1, "admin entry_added for member topic");

  const replyF = await admin.call<any>("wired_board_write", { conversation: `t${t2}`, text: `F ${suffix}`, reply: t2 });
  const f = replyF.id as string;
  const replyG = await member!.call<any>("wired_board_write", { conversation: `t${t2}`, text: `G ${suffix}`, reply: f });
  const g = replyG.id as string;
  const replyH = await admin.call<any>("wired_board_write", { conversation: `t${t2}`, text: `H ${suffix}`, reply: g });
  const h = replyH.id as string;
  const replyA = await member!.call<any>("wired_board_write", { conversation: `t${t1}`, text: `A ${suffix}` });
  const a = replyA.id as string;
  const replyB = await admin.call<any>("wired_board_write", { conversation: `t${t1}`, text: `B ${suffix}`, reply: a });
  const b = replyB.id as string;
  const replyC = await member!.call<any>("wired_board_write", { conversation: `t${t1}`, text: `C ${suffix}`, reply: b });
  const c = replyC.id as string;
  const replyD = await admin.call<any>("wired_board_write", { conversation: `t${t1}`, text: `D ${suffix}`, reply: b });
  const d = replyD.id as string;
  const replyE = await member!.call<any>("wired_board_write", { conversation: `t${t1}`, text: `E ${suffix}`, reply: a });
  const e = replyE.id as string;
  for (const [label, result, parent] of [["A", replyA, t1], ["B", replyB, a], ["C", replyC, b], ["D", replyD, b], ["E", replyE, a], ["F", replyF, t2], ["G", replyG, f], ["H", replyH, g]] as const) {
    check(typeof result.id === "string", `${label} missing 211 id`);
    check(typeof result.entry?.login === "string" && result.entry.login.length > 0, `${label} missing author login`);
    check(result.entry?.reply === parent, `${label} reply parent mismatch`);
    check(result.entry?.board === boardId, `${label} 352 board attribute mismatch`);
  }
  const eventC = await waitForEvent(admin!, (ev) => ev.type === "entry_added" && ev.entry?.id === c, "admin entry_added for nested reply C");
  check(eventC.entry.reply === b && eventC.entry.conversation === `t${t1}` && eventC.entry.board === boardId, "nested entry_added mismatch");
  const eventB = await waitForEvent(member!, (ev) => ev.type === "entry_added" && ev.entry?.id === b, "member entry_added for nested reply B");
  check(eventB.entry.reply === a && eventB.entry.conversation === `t${t1}` && eventB.entry.board === boardId, "member nested entry_added mismatch");

  step("read entries, trees, sorting and pagination");
  const t1Entries = await admin.call<any>("wired_entries", { action: "list", conversation: `t${t1}`, limit: 50 });
  check(t1Entries.entries.map((x: any) => x.id).join(",") === [t1, a, b, c, d, e].join(","), "topic one entry order mismatch");
  check(t1Entries.entries[0].conversation === `b${boardId}` && t1Entries.entries[0].title === "Root One", "topic root conversation/title mismatch");
  const byId = new Map<string, any>(t1Entries.entries.map((x: any) => [x.id, x]));
  for (const [id, parent] of [[a, t1], [b, a], [c, b], [d, b], [e, a]] as const) {
    check(byId.get(id)?.reply === parent, `entry ${id} parent mismatch in ENTRIES`);
    check(byId.get(id)?.conversation === `t${t1}`, `reply ${id} conversation mismatch`);
  }
  check(byId.get(c)?.text === `C ${suffix}` && byId.get(c)?.board === undefined, "reply C fields unexpected");

  const defaultBoard = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}`, limit: 50 });
  check(defaultBoard.entries.map((x: any) => x.id).join(",") === [t1, t2].join(","), "default board order mismatch");
  const firstTopic = defaultBoard.entries.find((x: any) => x.id === t1);
  const secondTopic = defaultBoard.entries.find((x: any) => x.id === t2);
  check(firstTopic?.replies === 5 && firstTopic?.last === e, "topic one replies/last mismatch");
  check(firstTopic?.last_nick === replyE.entry?.nick && typeof firstTopic?.last_time === "string", "topic one last-nick/last-time missing");
  check(secondTopic?.replies === 3 && secondTopic?.last === h, "topic two replies/last mismatch");
  check(secondTopic?.last_nick === replyH.entry?.nick && typeof secondTopic?.last_time === "string", "topic two last-nick/last-time missing");
  const sortedBoard = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}`, sort: "last" });
  check(sortedBoard.entries.map((x: any) => x.id).join(",") === [t2, t1].join(","), `sort=last board order mismatch: got ${sortedBoard.entries.map((x: any) => `${x.id}:last=${x.last}:replies=${x.replies}`).join(" | ")} expected ${t2},${t1}`);
  const pageOne = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}`, after: "0", limit: 1 });
  check(pageOne.entries.length === 1 && pageOne.entries[0].id === t1 && pageOne.more === true, "board after=0 limit=1 pagination mismatch");
  const pageTwo = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}`, after: t1, limit: 1 });
  check(pageTwo.entries.length === 1 && pageTwo.entries[0].id === t2 && pageTwo.more === false, "board after pagination mismatch");
  const pageLast = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}`, limit: 1 });
  check(pageLast.entries.length === 1 && pageLast.entries[0].id === t2 && pageLast.more === true, "board default last-page pagination mismatch");
  const beforeTwo = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}`, before: t2, limit: 50 });
  check(beforeTwo.entries.map((x: any) => x.id).join(",") === t1, "board before pagination mismatch");
  const topicPage = await admin.call<any>("wired_entries", { action: "list", conversation: `t${t1}`, after: "0", limit: 2 });
  check(topicPage.entries.map((x: any) => x.id).join(",") === [t1, a].join(",") && topicPage.more === true, "topic after=0 limit=2 pagination mismatch");
  const topicLast = await admin.call<any>("wired_entries", { action: "list", conversation: `t${t1}`, limit: 2 });
  check(topicLast.entries.map((x: any) => x.id).join(",") === [d, e].join(",") && topicLast.more === true, "topic default last-page pagination mismatch");
  const topicAfter = await admin.call<any>("wired_entries", { action: "list", conversation: `t${t1}`, after: a, limit: 2 });
  check(topicAfter.entries.map((x: any) => x.id).join(",") === [b, c].join(",") && topicAfter.more === true, "topic after pagination mismatch");

  step("markers and unread");
  const markersBefore = await admin.call<any>("wired_entries", { action: "markers" });
  check(markersBefore.markers.some((m: any) => m.conversation === `b${boardId}`), "MARKERS missing board marker");
  let boardView = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}` });
  const t1Before = boardView.entries.find((x: any) => x.id === t1);
  const t2Before = boardView.entries.find((x: any) => x.id === t2);
  check(t1Before?.unread === 4 && t2Before?.unread === 1, `unexpected initial unread: ${t1Before?.unread}/${t2Before?.unread}`);
  await admin.call("wired_seen", { conversation: `t${t1}`, id: b });
  boardView = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}` });
  check(boardView.entries.find((x: any) => x.id === t1)?.unread === 2, "topic SEEN did not update unread to 2");
  await admin.call("wired_seen", { conversation: `t${t1}`, id: "999999999999" });
  boardView = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}` });
  check(boardView.entries.find((x: any) => x.id === t1)?.unread === 0, "topic SEEN clamp did not mark read");
  await admin.call("wired_seen", { conversation: `b${boardId}`, id: h });
  boardView = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}` });
  check(boardView.entries.every((x: any) => x.unread === 0), "board SEEN did not mark all topics read");

  step("edit nested entries and topic");
  const editC = await member!.call<any>("wired_entry_edit", { id: c, text: `C edited ${suffix}` });
  check(editC.accepted === true, `EDIT reply C not accepted: ${JSON.stringify(editC)}; C author=${JSON.stringify(replyC.entry)}; member=${JSON.stringify(memberStatus.self)}`);
  const changedC = await waitForEvent(admin!, (ev) => ev.type === "entry_changed" && ev.entry?.id === c, "entry_changed for C");
  check(changedC.entry.text === `C edited ${suffix}` && changedC.entry.reply === b && typeof changedC.entry.edited === "string", "changed C fields mismatch");
  const editTopic = await member!.call<any>("wired_entry_edit", { id: t1, text: `root one edited ${suffix}`, title: "Root One Edited" });
  check(editTopic.accepted === true, "EDIT topic not accepted");
  const changedTopic = await waitForEvent(admin!, (ev) => ev.type === "entry_changed" && ev.entry?.id === t1, "entry_changed for topic");
  check(changedTopic.entry.title === "Root One Edited" && changedTopic.entry.replies === 5 && changedTopic.entry.last === e, "changed topic attributes mismatch");

  step("delete placeholders and nested branches");
  await admin.call("wired_entry_delete", { id: b });
  const placeholderB = await waitForEvent(admin!, (ev) => ev.type === "entry_changed" && ev.entry?.id === b && ev.entry?.deleted === true, "placeholder for B");
  check(placeholderB.entry.nick === "" && placeholderB.entry.login === "" && placeholderB.entry.text === "", "placeholder B content not cleared");
  check(placeholderB.entry.reply === a && placeholderB.entry.replies === 4 && placeholderB.entry.last === e, "placeholder B reply/replies/last mismatch");
  check(await serverCode(admin.call<any>("wired_entry_edit", { id: b, text: "x" }, { allowError: true })) === 540, "editing placeholder B did not fail with 540");
  check(await serverCode(admin.call<any>("wired_entry_delete", { id: b }, { allowError: true })) === 540, "deleting placeholder B did not fail with 540");
  check(await serverCode(admin.call<any>("wired_entry_delete", { id: a, tree: true }, { allowError: true })) === 540, "DELETEENTRY tree=1 on reply did not fail with 540");
  await admin.call("wired_entry_delete", { id: c });
  await waitForEvent(admin!, (ev) => ev.type === "entry_removed" && ev.id === c, "entry_removed C");
  await admin.call("wired_entry_delete", { id: d });
  await waitForEvent(admin!, (ev) => ev.type === "entry_removed" && ev.id === d, "entry_removed D");
  await waitForEvent(admin!, (ev) => ev.type === "entry_removed" && ev.id === b, "entry_removed placeholder B");
  const topicAfterDeletes = await admin.call<any>("wired_entries", { action: "list", conversation: `t${t1}`, limit: 50 });
  check(topicAfterDeletes.entries.map((x: any) => x.id).join(",") === [t1, a, e].join(","), "topic one entries after branch deletes mismatch");
  boardView = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}` });
  check(boardView.entries.find((x: any) => x.id === t1)?.replies === 2 && boardView.entries.find((x: any) => x.id === t1)?.last === e, "topic replies/last after branch deletes mismatch");

  step("delete topic root placeholder and tree delete");
  await admin.call("wired_entry_delete", { id: t2 });
  const placeholderT2 = await waitForEvent(admin!, (ev) => ev.type === "entry_changed" && ev.entry?.id === t2 && ev.entry?.deleted === true, "placeholder for topic t2");
  check(placeholderT2.entry.title === undefined && placeholderT2.entry.text === "" && placeholderT2.entry.replies === 3, "placeholder topic mismatch");
  check(await serverCode(admin.call<any>("wired_entry_delete", { id: t2 }, { allowError: true })) === 540, "DELETEENTRY placeholder without tree did not fail with 540");
  await admin.call("wired_entry_delete", { id: t2, tree: true });
  await waitForEvent(admin!, (ev) => ev.type === "entry_removed" && ev.id === t2, "entry_removed topic t2 tree");
  check(await serverCode(admin.call<any>("wired_entries", { action: "list", conversation: `t${t2}`, limit: 10 }, { allowError: true })) === 540, "ENTRIES deleted topic did not fail with 540");
  boardView = await admin.call<any>("wired_entries", { action: "list", conversation: `b${boardId}` });
  check(boardView.entries.map((x: any) => x.id).join(",") === t1, "board after tree delete mismatch");

  step("boards access revocation and events");
  member!.call("wired_events", { since: 0, limit: 500, wait_ms: 0 }).catch(() => undefined);
  await admin.call("wired_boards", {
    action: "edit",
    board_id: boardId,
    access: [{ kind: "user", name: memberLogin, read: false, topics: false, replies: false }],
  });
  const removed = await waitForEvent(member!, (ev) => ev.type === "board_removed" && ev.board === boardId, "member board_removed 362");
  check(removed.board === boardId, "362 board mismatch");
  check(!(await member!.call<any>("wired_boards", { action: "list" })).boards.some((b: any) => b.id === boardId), "revoked board still listed for member");
  check(await serverCode(member!.call<any>("wired_entries", { action: "list", conversation: `b${boardId}` }, { allowError: true })) === 540, "revoked ENTRIES did not fail with 540");
  check(await serverCode(member!.call<any>("wired_entry_edit", { id: e, text: "x" }, { allowError: true })) === 540, "revoked EDIT did not fail with 540");
  check(await serverCode(member!.call<any>("wired_board_write", { conversation: `t${t1}`, text: "x" }, { allowError: true })) === 540, "revoked WRITE did not fail with 540");

  step("cleanup board and account");
  await admin.call("wired_boards", { action: "delete", board_id: boardId });
  boardId = undefined;
  await admin.call("wired_accounts", { action: "delete_user", name: memberLogin });
  memberCreated = false;
  await member!.close();
  member = undefined;
  process.stdout.write(`[e2e12-boards] PASS (${checks} assertions)\n`);
} catch (error) {
  process.stderr.write(`[e2e12-boards] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (admin) {
    try {
      if (boardId) await admin.call("wired_boards", { action: "delete", board_id: boardId }, { allowError: true });
    } catch {}
    try {
      if (memberCreated) await admin.call("wired_accounts", { action: "delete_user", name: memberLogin }, { allowError: true });
    } catch {}
    await admin.close();
  }
  if (member) await member.close();
  for (const root of roots) await rm(root, { recursive: true, force: true });
}
