#!/usr/bin/env bun
/**
 * Live Wired 1.2 Build 8 convention test.
 *
 * Usage: WIRED_ENV_FILE=.env2 bun run test:e2e12-build8
 * Uses the local test server; creates a temp invitation code and temp account, then removes them.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const suffix = `${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const tempUser = `mcp8-${suffix}`;
const tempUser2 = `mcp8b-${suffix}`;
const tempPassword = `pw8-${suffix}`;
const tempPassword2 = `pw8b-${suffix}`;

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
  process.stdout.write(`[e2e12-build8] ${name}\n`);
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
function errorCode(value: unknown): number | undefined {
  const n = Number((value as { server_code?: unknown })?.server_code);
  return Number.isFinite(n) ? n : undefined;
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
  const client = new Client({ name: "wired-mcp-e2e-build8", version: "1.0.0" });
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

let admin: Rpc | undefined;
let member: Rpc | undefined;
let userCreated = false;
let user2Created = false;
const codeIds: string[] = [];

try {
  admin = await connectRpc({});
  const adminStatus = await waitReady(admin);
  const host = String(adminStatus.connection.host);
  const port = Number(adminStatus.connection.port);
  const registerMode = adminStatus.protocol?.parameters?.register;
  check(registerMode === "invite" || registerMode === "open" || registerMode === "approval", `register mode is ${String(registerMode)}`);

  step("invitation link parse and build");
  const builtPublic = await admin.call<any>("wired_invite", {
    action: "build",
    host: "harbor.example.com",
    port: 2000,
    code: "K7QF2MZX4RTB3WNA",
  });
  check(builtPublic.invite_link === "wired://harbor.example.com/?invite=K7QF2MZX4RTB3WNA", "public invite link mismatch");
  const builtIpv6 = await admin.call<any>("wired_invite", {
    action: "build",
    host: "2001:db8::1",
    port: 2010,
    code: "ABC123",
  });
  check(builtIpv6.invite_link === "wired://[2001:db8::1]:2010/?invite=ABC123", "IPv6 invite link mismatch");
  const builtLocal = await admin.call<any>("wired_invite", { action: "build", host: "127.0.0.1", code: "ABC123" });
  check(builtLocal.invite_link === undefined && typeof builtLocal.invite_link_omitted_reason === "string", "local host should omit invite link");
  const parsed = await admin.call<any>("wired_invite", {
    action: "parse",
    link: "wired://login:password@harbor.example.com:2010/?foo=1&invite=FIRST&invite=SECOND",
  });
  check(parsed.host === "harbor.example.com" && parsed.port === 2010 && parsed.code === "FIRST", "invite parse mismatch");
  check(parsed.requires_confirmation === true, "invite parse did not require confirmation");
  const sanitized = await admin.call<any>("wired_invite", {
    action: "parse",
    link: `wired://harbor.example.com/?invite=${encodeURIComponent("A\u0000B\u0007" + "C".repeat(45))}`,
  });
  check(sanitized.code === "AB" + "C".repeat(38), "invite code sanitization mismatch");

  step("create invitation codes and links");
  const createdLocal = await admin.call<any>("wired_codes", { action: "create", note: "build8 local" });
  check(typeof createdLocal.id === "string" && typeof createdLocal.code === "string", "CREATECODE did not return id/code");
  codeIds.push(createdLocal.id);
  check(createdLocal.invite_link === undefined && typeof createdLocal.invite_link_omitted_reason === "string", "configured localhost code should omit invite link");
  const createdPublic = await admin.call<any>("wired_codes", {
    action: "create",
    note: "build8 public",
    public_host: "wired.example.org",
    public_port: 2000,
  });
  check(typeof createdPublic.id === "string" && typeof createdPublic.code === "string", "public CREATECODE did not return id/code");
  codeIds.push(createdPublic.id);
  check(createdPublic.invite_link === `wired://wired.example.org/?invite=${encodeURIComponent(createdPublic.code)}`, "CREATECODE invite link mismatch");
  const parsedCreated = await admin.call<any>("wired_invite", { action: "parse", link: createdPublic.invite_link });
  check(parsedCreated.host === "wired.example.org" && parsedCreated.code === createdPublic.code, "created link did not parse back");

  step("register with invite link and confirm safety");
  const localLink = `wired://${host.includes(":") ? `[${host}]` : host}${port === 2000 ? "" : `:${port}`}/?invite=${encodeURIComponent(createdLocal.code)}`;
  const unconfirmed = await admin.call<any>("wired_register", {
    login: tempUser,
    password: tempPassword,
    invite_link: localLink,
  });
  check(unconfirmed.registered === false && unconfirmed.requires_confirmation === true, "invite registration without confirm did not stop");
  check(unconfirmed.server?.host === host && unconfirmed.server?.port === port, "confirmation result missing server");
  const usersBefore = await admin.call<any>("wired_accounts", { action: "list_users" });
  check(!usersBefore.users.includes(tempUser), "account was created without confirmation");
  const registered = await admin.call<any>("wired_register", {
    login: tempUser,
    password: tempPassword,
    invite_link: localLink,
    confirm: true,
  });
  check(registered.registered === true, `invite REGISTER failed: ${JSON.stringify(registered)}`);
  userCreated = true;
  const account = await admin.call<any>("wired_accounts", { action: "read_user", name: tempUser });
  check(typeof account.group === "string" && account.group.length > 0, "new account has no group");
  step(`new account group: ${account.group}`);

  const reused = await admin.call<any>("wired_register", {
    login: tempUser2,
    password: tempPassword2,
    code: createdLocal.code,
  }, { allowError: true });
  const reusedCode = errorCode(reused.error);
  check(reusedCode === 543 || reusedCode === 541, `reused code returned ${String(reusedCode)}: ${JSON.stringify(reused)}`);
  if (reusedCode === 543) check(reused.error.details?.retry === undefined, "reused code should be 543 without retry");

  step("member INFO 516 is available=false");
  member = await connectRpc({ WIRED_USERNAME: tempUser, WIRED_PASSWORD: tempPassword });
  const memberStatus = await waitReady(member);
  check(memberStatus.self?.login === tempUser, "member login mismatch");
  const infoResult = await member.raw("wired_server", { action: "info", user_id: adminStatus.self.id });
  check(infoResult.isError !== true, "INFO 516 was returned as a tool error");
  const info = parse<any>(infoResult);
  check(info.available === false && info.code === 516, `INFO 516 payload mismatch: ${JSON.stringify(info)}`);
  check(/get-user-info/i.test(String(info.note)), "INFO 516 note missing explanation");

  step("cleanup");
  await member.close();
  member = undefined;
  const deleted = await admin.call("wired_accounts", { action: "delete_user", name: tempUser });
  check(deleted.accepted === true, "temp account cleanup failed");
  userCreated = false;
  for (const id of codeIds) {
    try {
      await admin.call("wired_codes", { action: "delete", code_id: id });
    } catch {
      // A used invitation code may already be gone.
    }
  }
  codeIds.length = 0;
  process.stdout.write(`[e2e12-build8] PASS (${checks} assertions)\n`);
} catch (error) {
  process.stderr.write(`[e2e12-build8] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (member) await member.close();
  if (admin) {
    if (userCreated) {
      try {
        await admin.call("wired_accounts", { action: "delete_user", name: tempUser }, { allowError: true });
      } catch {}
    }
    if (user2Created) {
      try {
        await admin.call("wired_accounts", { action: "delete_user", name: tempUser2 }, { allowError: true });
      } catch {}
    }
    for (const id of codeIds) {
      try {
        await admin.call("wired_codes", { action: "delete", code_id: id });
      } catch {}
    }
    await admin.close();
  }
}
