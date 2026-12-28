#!/usr/bin/env bun
/**
 * Live Wired 1.2 Build 9 settings/monitor/bans/event-log test.
 *
 * Usage: WIRED_ENV_FILE=.env2 bun run test:e2e12-build9
 * Uses the local test server; creates a temp account, changes and restores ban-time,
 * and disconnects the temp account by same-address BAN (banned=0). Removes the temp account.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const suffix = `${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const tempUser = `mcp9-${suffix}`;
const tempPassword = `pw9-${suffix}`;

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
  process.stdout.write(`[e2e12-build9] ${name}\n`);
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
  const client = new Client({ name: "wired-mcp-e2e-build9", version: "1.0.0" });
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

async function waitForState(rpc: Rpc, predicate: (status: any) => boolean, description: string, timeoutMs = 6000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const status = await rpc.call<any>("wired_status", {});
      if (predicate(status)) return status;
      last = status.connection?.state;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(150);
  }
  throw new Error(`Timed out waiting for ${description} (last ${String(last)})`);
}

async function expectServerError(rpc: Rpc, name: string, args: Record<string, unknown>, code: number, description: string): Promise<void> {
  const result = await rpc.raw(name, args);
  const data = parse<any>(result);
  check(result.isError === true, `${description}: expected error result`);
  check(errorCode(data?.error) === code, `${description}: expected ${code}, got ${JSON.stringify(data)}`);
}

let admin: Rpc | undefined;
let member: Rpc | undefined;
let failedLogin: Rpc | undefined;
let userCreated = false;
let originalBanTime: string | undefined;
let banTimeChanged = false;

try {
  admin = await connectRpc({});
  const adminStatus = await waitForState(admin, (s) => s.connection?.state === "ready" && s.protocol?.extended === true, "admin ready");
  const caps = adminStatus.protocol?.capabilities ?? {};
  check(caps.settings === 1 && caps.monitor === 1 && caps.events === 1, "Build 9 capabilities not granted");
  step("settings list and monitor/bans/event baseline");
  const listed = await admin.call<any>("wired_settings", { action: "list" });
  check(Array.isArray(listed.settings) && listed.settings.length > 0, "SETTINGS returned no settings");
  check(listed.file === "writable" || listed.file === "unwritable" || listed.file === "changed", "SETTINGS file state missing");
  const settingNames = new Set(listed.settings.map((s: any) => s.name));
  check(settingNames.has("ban-time") && settingNames.has("port") && settingNames.has("banner"), "SETTINGS missing expected entries");
  const portSetting = listed.settings.find((s: any) => s.name === "port");
  check(portSetting?.fixed === true, "fixed setting missing fixed=1");
  const bannerSetting = listed.settings.find((s: any) => s.name === "banner");
  check(typeof bannerSetting?.value === "string" && !("default" in (bannerSetting ?? {})), "banner settings shape mismatch");

  const monitor = await admin.call<any>("wired_monitor", {});
  check(Array.isArray(monitor.users) && monitor.users.some((u: any) => u.uid === adminStatus.self.id), "MONITOR missing admin user");
  check(typeof monitor.since === "string" && typeof monitor.logins === "number", "MONITOR stats missing");
  check(monitor.users.every((u: any) => Array.isArray(u.transfers)), "MONITOR transfers missing");

  const bansBefore = await admin.call<any>("wired_bans", { action: "list" });
  check(Array.isArray(bansBefore.bans), "BANS list missing");

  const eventsBefore = await admin.call<any>("wired_event_log", { limit: 5 });
  check(Array.isArray(eventsBefore.events) && typeof eventsBefore.more === "boolean", "EVENTS shape mismatch");
  check(typeof eventsBefore.kept === "number", "EVENTS kept missing");

  step("SETSETTINGS change, event log and restore");
  const banTimeSetting = listed.settings.find((s: any) => s.name === "ban-time");
  originalBanTime = String(banTimeSetting.value);
  check(/^\d+$/.test(originalBanTime), "ban-time is not numeric");
  const originalNumber = Number(originalBanTime);
  const newBanTime = originalNumber >= 2592000 ? String(originalNumber - 1) : String(originalNumber + 1);
  if (listed.file === "writable") {
    const changed = await admin.call<any>("wired_settings", { action: "set", changes: { "ban-time": newBanTime } });
    banTimeChanged = true;
    check(changed.accepted === true, "SETSETTINGS not accepted");
    check(changed.changed?.some((s: any) => s.name === "ban-time" && s.value === newBanTime), "SETSETTINGS 651 missing ban-time");
    const log = await admin.call<any>("wired_event_log", { group: "settings", limit: 1 });
    const event = log.events[0];
    check(event?.event === "setting-changed" && event.attributes?.setting === "ban-time", "event log missing setting-changed");
    check(event.attributes?.new === newBanTime && event.attributes?.old === originalBanTime, "setting-changed old/new mismatch");
    const restored = await admin.call<any>("wired_settings", { action: "set", changes: { "ban-time": originalBanTime } });
    banTimeChanged = false;
    check(restored.accepted === true, "SETSETTINGS restore not accepted");
    check(restored.changed?.some((s: any) => s.name === "ban-time" && s.value === originalBanTime), "SETSETTINGS restore 651 mismatch");
  } else {
    step(`settings file is ${listed.file}; skipping mutation test`);
  }

  step("temp member without new rights gets 516 for all six commands");
  await admin.call("wired_accounts", { action: "create_user", name: tempUser, password: tempPassword });
  userCreated = true;
  member = await connectRpc({
    WIRED_USERNAME: tempUser,
    WIRED_PASSWORD: tempPassword,
    WIRED_ALLOW_WRITE: "1",
    WIRED_ALLOW_DELETE: "1",
    WIRED_ALLOW_RIGHTS: "1",
  });
  const memberStatus = await waitForState(member, (s) => s.connection?.state === "ready" && s.protocol?.extended === true, "member ready");
  check(memberStatus.self?.login === tempUser, "member login mismatch");
  const memberEffective: string[] = memberStatus.rights?.effective ?? [];
  check(!memberEffective.includes("change-settings") && !memberEffective.includes("read-events"), "member unexpectedly has Build 9 rights");
  await expectServerError(member, "wired_settings", { action: "list" }, 516, "SETTINGS as low-rights member");
  await expectServerError(member, "wired_settings", { action: "set", changes: { "ban-time": originalBanTime } }, 516, "SETSETTINGS as low-rights member");
  await expectServerError(member, "wired_monitor", {}, 516, "MONITOR as low-rights member");
  await expectServerError(member, "wired_bans", { action: "list" }, 516, "BANS as low-rights member");
  await expectServerError(member, "wired_bans", { action: "lift", ban_id: "1" }, 516, "LIFTBAN as low-rights member");
  await expectServerError(member, "wired_event_log", { limit: 1 }, 516, "EVENTS as low-rights member");

  step("same-address BAN only disconnects (banned=0)");
  const memberId = memberStatus.self.id as number;
  const banResult = await admin.call<any>("wired_moderate", { action: "ban", user_id: memberId, message: "build9 self-address test" });
  check(banResult.accepted === true && banResult.banned === false, `same-address BAN should report banned=false: ${JSON.stringify(banResult)}`);
  check(typeof banResult.note === "string" && /Nobody was banned/i.test(banResult.note), "same-address BAN note missing");
  const bansAfter = await admin.call<any>("wired_bans", { action: "list" });
  check(!bansAfter.bans.some((b: any) => b.user === tempUser), "same-address BAN stored a ban");
  await waitForState(member, (s) => s.connection?.state !== "ready", "member disconnected after same-address BAN");
  await member.close();
  member = undefined;

  step("lift unknown ban returns 540");
  const liftUnknown = await admin.raw("wired_bans", { action: "lift", ban_id: "999999999" });
  check(liftUnknown.isError === true && errorCode(parse<any>(liftUnknown)?.error) === 540, "LIFTBAN unknown id did not return 540");

  step("failed login appears in EVENTS logins");
  for (let attempt = 0; attempt < 2; attempt++) {
    failedLogin = await connectRpc({ WIRED_USERNAME: tempUser, WIRED_PASSWORD: `wrong-${tempPassword}` });
    await waitForState(failedLogin, (s) => s.connection?.state === "auth_failed", "auth failure", 6000);
    await failedLogin.close();
    failedLogin = undefined;
  }
  const loginLog = await admin.call<any>("wired_event_log", { group: "logins", limit: 1 });
  const loginEvent = loginLog.events[0];
  check(loginEvent?.event === "login-failed", `latest login event is ${JSON.stringify(loginEvent)}`);
  check(Number(loginEvent.attributes?.count) >= 2, `login-failed count too low: ${JSON.stringify(loginEvent)}`);

  step("cleanup");
  await admin.call("wired_accounts", { action: "delete_user", name: tempUser });
  userCreated = false;
  process.stdout.write(`[e2e12-build9] PASS (${checks} assertions)\n`);
} catch (error) {
  process.stderr.write(`[e2e12-build9] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (member) await member.close();
  if (failedLogin) await failedLogin.close();
  if (admin) {
    if (banTimeChanged && originalBanTime !== undefined) {
      try {
        await admin.call("wired_settings", { action: "set", changes: { "ban-time": originalBanTime } });
      } catch {}
    }
    if (userCreated) {
      try {
        await admin.call("wired_accounts", { action: "delete_user", name: tempUser });
      } catch {}
    }
    await admin.close();
  }
}
