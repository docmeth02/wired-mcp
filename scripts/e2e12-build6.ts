#!/usr/bin/env bun
/**
 * Live Wired 1.2 Build 6/7 MCP test.
 *
 * Usage: WIRED_ENV_FILE=.env2 bun run test:e2e12-build6
 * Uses the local test server; creates a temp member account and temp files, then removes them.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const suffix = `${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const tempUser = `mcp7-${suffix}`;
const tempPassword = `pw7-${suffix}`;
const uploadPaths = [`/Uploads/mcp7-a-${suffix}.txt`, `/Uploads/mcp7-b-${suffix}.txt`];
const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const pngBytes = Buffer.from(pngBase64, "base64");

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
  process.stdout.write(`[e2e12-build6] ${name}\n`);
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
function rfc3339(time: Date): string {
  return time.toISOString().replace(/\.\d{3}Z$/, "Z");
}
function errorCode(error: unknown): number | undefined {
  const value = Number((error as { server_code?: unknown })?.server_code);
  return Number.isFinite(value) ? value : undefined;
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
  const client = new Client({ name: "wired-mcp-e2e-build6", version: "1.0.0" });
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
      } catch {}
    },
  };
}

async function waitReady(rpc: Rpc, timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const status = await rpc.call<any>("wired_status", {});
      if (status.connection?.state === "ready" && status.protocol?.extended === true) return status;
      last = status.connection?.state;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(150);
  }
  throw new Error(`Timed out waiting for ready client (${String(last)})`);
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

let admin: Rpc | undefined;
let member: Rpc | undefined;
let roots: string[] = [];
let userCreated = false;
let entryIds: string[] = [];
let uploadedPaths: string[] = [];

try {
  const adminRoot = await mkdtemp(path.join(tmpdir(), "wired-e2e-build6-admin-"));
  const memberRoot = await mkdtemp(path.join(tmpdir(), "wired-e2e-build6-member-"));
  roots = [adminRoot, memberRoot];
  await writeFile(path.join(memberRoot, "avatar.png"), pngBytes);
  await writeFile(path.join(adminRoot, "upload-a.txt"), `alpha-${suffix}\n`);
  await writeFile(path.join(adminRoot, "upload-b.txt"), `beta-${suffix}\n`);

  admin = await connectRpc({ WIRED_LOCAL_ROOT: adminRoot });
  const adminStatus = await waitReady(admin);
  step("negotiation");
  const caps = adminStatus.protocol?.capabilities ?? {};
  check(caps.change === 2 && caps.account === 2 && caps.profile === 1 && caps.files === 1 && caps.pictures === 1, "Build 6 capabilities not granted");
  check((adminStatus.protocol?.parameters?.lines ?? 0) >= 2, "lines parameter missing");
  check((adminStatus.protocol?.parameters?.pictures ?? 0) >= 1, "pictures parameter missing");
  check((adminStatus.protocol?.parameters?.reactions ?? 0) >= 1, "reactions parameter missing");
  check(typeof adminStatus.self?.last_session_start === "string" || adminStatus.self?.last_session_start === null, "last_session_start missing from status");
  const adminEffective: string[] = adminStatus.rights?.effective ?? [];
  check(adminEffective.includes("react") && adminEffective.includes("edit-profile") && adminEffective.includes("read-connects") && adminEffective.includes("send-pictures"), "new admin rights missing");

  step("temp member and hide-activity");
  await admin.call("wired_accounts", {
    action: "create_user",
    name: tempUser,
    password: tempPassword,
    rights: {
      react: true,
      "edit-profile": true,
      "send-pictures": true,
      "style-text": true,
      "hide-activity": true,
    },
  });
  userCreated = true;
  let account = await admin.call<any>("wired_accounts", { action: "read_user", name: tempUser });
  check(account.rights?.effective?.includes("react") && account.rights?.effective?.includes("hide-activity"), "member new rights missing");
  member = await connectRpc({
    WIRED_LOCAL_ROOT: memberRoot,
    WIRED_USERNAME: tempUser,
    WIRED_PASSWORD: tempPassword,
  });
  const memberStatus = await waitReady(member);
  check(memberStatus.self?.login === tempUser, "temp member login mismatch");
  check(memberStatus.rights?.effective?.includes("hide-activity"), "hide-activity not in own effective rights");
  const hiddenConnects = await admin.call<any>("wired_connects", { limit: 200 });
  check(!hiddenConnects.connects.some((entry: any) => entry.login === tempUser), "hide-activity account appeared in CONNECTS");
  const hiddenProfile = await admin.call<any>("wired_user_profile", { action: "get", login: tempUser });
  check(hiddenProfile.login === tempUser, "PROFILE failed for hide-activity account");
  check(hiddenProfile.seen === undefined, "hide-activity profile exposed seen");
  await admin.call("wired_accounts", { action: "edit_user", name: tempUser, rights: { "hide-activity": null } });
  account = await admin.call<any>("wired_accounts", { action: "read_user", name: tempUser });
  check(!account.rights?.effective?.includes("hide-activity"), "hide-activity right was not removed");
  await member.call("wired_session", { action: "reconnect" });
  const memberReconnected = await waitReady(member);
  check(memberReconnected.connection?.state === "ready", "member reconnect failed");
  const visibleConnects = await admin.call<any>("wired_connects", { limit: 200 });
  check(visibleConnects.connects.some((entry: any) => entry.login === tempUser), "member missing from CONNECTS after removing hide-activity");

  step("multiline messages, replies, placeholders and reactions");
  const rootText = `root line one\nroot line two`;
  const rootSent = await member.call<any>("wired_send", { chat_id: 1, message: rootText });
  check(typeof rootSent.id === "string", "multiline SAY did not return id");
  const rootId = rootSent.id as string;
  entryIds.push(rootId);
  const rootEvent = await waitForEvent(member, (event) => event.type === "chat" && event.id === rootId && event.message === rootText, "multiline chat event");
  check(rootEvent.message.includes("\n") && rootEvent.pictures === undefined, "multiline event malformed");
  const replySent = await member.call<any>("wired_send", { chat_id: 1, message: `reply ${suffix}`, reply: rootId });
  check(typeof replySent.id === "string", "reply SAY did not return id");
  const replyId = replySent.id as string;
  entryIds.push(replyId);
  const replyEvent = await waitForEvent(member, (event) => event.type === "chat" && event.id === replyId, "reply chat event");
  check(replyEvent.reply === rootId, "reply id missing from 300 event");
  const tooManyLines = await member.call<any>("wired_send", { chat_id: 1, message: Array.from({ length: 101 }, (_, index) => `line ${index}`).join("\n") }, { allowError: true });
  check(errorCode(tooManyLines.error) === 542, `101-line message was not refused with 542: ${JSON.stringify(tooManyLines)}`);

  const emoji = "\u{1F44D}";
  await member.call("wired_reactions", { action: "add", entry_id: rootId, emoji });
  const reactionEvent = await waitForEvent(member, (event) => event.type === "reaction" && event.id === rootId && event.emoji === emoji && event.add === true, "reaction add event");
  check(reactionEvent.count === 1, "reaction add count mismatch");
  const listedReactions = await member.call<any>("wired_reactions", { action: "list", entry_id: rootId });
  check(listedReactions.reactions.some((entry: any) => entry.emoji === emoji && entry.add === true && entry.count === 1 && entry.login === tempUser), "REACTIONS list missing reaction");
  const entriesWithReaction = await member.call<any>("wired_entries", { action: "list", conversation: "c1", limit: 200 });
  const rootEntry = entriesWithReaction.entries.find((entry: any) => entry.id === rootId);
  check(rootEntry?.text === rootText && rootEntry?.reactions?.some((item: any) => item.emoji === emoji && item.count === 1 && item.own === true), "350 reaction summary missing");
  const invalidReaction = await member.call<any>("wired_reactions", { action: "add", entry_id: rootId, emoji: ":+1:" }, { allowError: true });
  check(errorCode(invalidReaction.error) === 542, "invalid emoji did not return 542");
  await member.call("wired_reactions", { action: "remove", entry_id: rootId, emoji });
  await waitForEvent(member, (event) => event.type === "reaction" && event.id === rootId && event.emoji === emoji && event.add === false, "reaction remove event");
  const removedReactions = await member.call<any>("wired_reactions", { action: "list", entry_id: rootId });
  check(!removedReactions.reactions.some((entry: any) => entry.emoji === emoji && entry.id === rootId), "reaction remained after removal");

  await member.call("wired_entry_delete", { id: rootId });
  const placeholder = await waitForEvent(member, (event) => event.type === "entry_changed" && event.entry?.id === rootId && event.entry?.deleted === true, "placeholder for answered entry");
  check(placeholder.entry.nick === "" && placeholder.entry.text === "", "placeholder not empty");
  await member.call("wired_entry_delete", { id: replyId });
  await waitForEvent(member, (event) => event.type === "entry_removed" && event.id === replyId, "reply removal");
  await waitForEvent(member, (event) => event.type === "entry_removed" && event.id === rootId, "placeholder removal");
  entryIds = entryIds.filter((id) => id !== rootId && id !== replyId);

  step("profiles and picture upload/download");
  const hardProfile = await member.call<any>("wired_user_profile", {
    action: "set",
    text: "Profile text",
    style: "bold:0,7",
    links: [
      { name: "Home", address: "https://example.org:8443/path" },
      { name: "Wired", address: "wired://server:2000/x" },
    ],
    image_path: "avatar.png",
  });
  check(hardProfile.accepted === true && hardProfile.fields.includes("image"), "SETPROFILE failed");
  const profile = await admin.call<any>("wired_user_profile", { action: "get", login: tempUser });
  check(profile.text === "Profile text" && profile.style === "bold:0,7", "PROFILE text/style mismatch");
  check(profile.links?.[0]?.address === "https://example.org:8443/path" && profile.links?.[1]?.address === "wired://server:2000/x", "PROFILE link addresses lost colons");
  check(profile.image_included === true && typeof profile.since === "string", "PROFILE image/since missing");
  check(profile.seen === undefined, "PROFILE seen present while member is connected");

  const uploadedPicture = await member.call<any>("wired_pictures", { action: "upload", local_path: "avatar.png" });
  check(typeof uploadedPicture.picture_id === "string" && uploadedPicture.accepted === true, "ATTACH/upload failed");
  const pictureId = uploadedPicture.picture_id as string;
  const pictureSent = await member.call<any>("wired_send", { chat_id: 1, message: `picture ${suffix}`, picture_ids: [pictureId] });
  check(typeof pictureSent.id === "string", "picture SAY did not return id");
  const pictureEntryId = pictureSent.id as string;
  entryIds.push(pictureEntryId);
  const pictureEvent = await waitForEvent(member, (event) => event.type === "chat" && event.id === pictureEntryId, "picture chat event");
  check(pictureEvent.pictures?.some((picture: any) => picture.id === pictureId), "300 picture metadata missing");
  const pictureEntries = await member.call<any>("wired_entries", { action: "list", conversation: "c1", limit: 200 });
  const pictureEntry = pictureEntries.entries.find((entry: any) => entry.id === pictureEntryId);
  check(pictureEntry?.pictures?.some((picture: any) => picture.id === pictureId && picture.type === "png" && picture.width === 1 && picture.height === 1 && picture.name === "Picture.png"), "350 picture metadata/neutral name missing");
  const pictureDownload = await admin.call<any>("wired_pictures", { action: "download", picture_id: pictureId, dest: "downloaded.png" });
  check(pictureDownload.image_included === true && pictureDownload.size === pngBytes.length, "picture download metadata mismatch");
  const downloadedBytes = await readFile(path.join(adminRoot, "downloaded.png"));
  check(downloadedBytes.equals(pngBytes), "downloaded picture bytes mismatch");

  step("new files");
  for (const [index, remote] of uploadPaths.entries()) {
    const local = index === 0 ? "upload-a.txt" : "upload-b.txt";
    await admin.call("wired_upload", { local_path: local, remote_path: remote });
    uploadedPaths.push(remote);
  }
  const since = rfc3339(new Date(Date.now() - 2000));
  const firstPage = await admin.call<any>("wired_new_files", { since, limit: 1 });
  check(firstPage.files.length <= 1 && firstPage.more === true, "NEWFILES first page malformed");
  const firstFile = firstPage.files[0];
  check(firstFile && uploadPaths.includes(firstFile.path) && typeof firstFile.id === "string" && typeof firstFile.found === "string", "NEWFILES first file missing metadata");
  const secondPage = await admin.call<any>("wired_new_files", { since, limit: 1, before: firstPage.next_before });
  check(secondPage.files.length === 1 && secondPage.files[0].path !== firstFile.path && uploadPaths.includes(secondPage.files[0].path), "NEWFILES before pagination mismatch");
  check(secondPage.more === true || secondPage.more === false, "NEWFILES more not boolean");

  step("applications list");
  const applications = await admin.call<any>("wired_applications", { action: "list" });
  check(Array.isArray(applications.applications), "APPLICATIONS list not array");

  step("cleanup");
  for (const id of entryIds) await member.call("wired_entry_delete", { id }, { allowError: true }).catch(() => {});
  entryIds = [];
  for (const remote of uploadedPaths) await admin.call("wired_delete", { path: remote }, { allowError: true }).catch(() => {});
  uploadedPaths = [];
  await member.close();
  member = undefined;
  const seenAfterDisconnect = await admin.call<any>("wired_user_profile", { action: "get", login: tempUser });
  check(typeof seenAfterDisconnect.seen === "string", "PROFILE seen missing after member disconnected");
  await admin.call("wired_accounts", { action: "delete_user", name: tempUser });
  userCreated = false;
  process.stdout.write(`[e2e12-build6] PASS (${checks} assertions)\n`);
} catch (error) {
  process.stderr.write(`[e2e12-build6] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (member) await member.close();
  if (admin) {
    for (const remote of uploadedPaths) {
      try {
        await admin.call("wired_delete", { path: remote }, { allowError: true });
      } catch {}
    }
    if (userCreated) {
      try {
        await admin.call("wired_accounts", { action: "delete_user", name: tempUser }, { allowError: true });
      } catch {}
    }
    await admin.close();
  }
  for (const root of roots) await rm(root, { recursive: true, force: true });
}
