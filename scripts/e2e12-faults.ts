#!/usr/bin/env bun
/**
 * Live Wired 1.2 bad-condition E2E test against a disposable copy of the local test server.
 *
 * Usage: WIRED_ENV_FILE=.env2 bun run test:e2e12-faults
 *
 * Never touches the shared local server or its admin account. It copies the local test server
 * configuration/accounts into a temp directory, starts an isolated `wired` daemon on a free port,
 * and tests:
 *   - an account with very few rights,
 *   - access to a board removed while waiting for events,
 *   - a lost control connection during a tagged board command,
 *   - a full server stop and restart with reconnect/state recovery.
 *
 * The isolated copy is removed in finally.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, createConnection, type Server, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const suffix = `${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const lowLogin = `mcplow-${suffix}`;
const lowPassword = `pw-low-${suffix}`;
const SERVER_SOURCE =
  process.env.WIRED_TEST_SERVER_DATA ??
  path.join(homedir(), "Library", "Application Support", "Wired Server Test");
const SERVER_BIN =
  process.env.WIRED_TEST_SERVER_BIN ??
  "/Users/mathiasmauermann/Desktop/Wired-Tests/Build 10/Wired Classic Server Test.app/Contents/MacOS/wired";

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
  process.stdout.write(`[e2e12-faults] ${name}\n`);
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
  const client = new Client({ name: "wired-mcp-e2e12-faults", version: "1.0.0" });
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

async function waitReady(rpc: Rpc, timeoutMs = 20000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const status = await rpc.call<any>("wired_status", { refresh: true });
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

function serverErrorCode(result: any): number {
  return Number(result?.error?.server_code);
}

async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = 24000 + Math.floor(Math.random() * 20000);
    const free = async (candidate: number): Promise<boolean> =>
      await new Promise((resolve) => {
        const socket = createConnection({ host: "127.0.0.1", port: candidate });
        socket.setTimeout(250);
        socket.once("connect", () => {
          socket.destroy();
          resolve(false);
        });
        socket.once("timeout", () => {
          socket.destroy();
          resolve(true);
        });
        socket.once("error", () => resolve(true));
      });
    if ((await free(port)) && (await free(port + 1))) return port;
  }
  throw new Error("Could not find two free consecutive ports");
}

async function waitPort(port: number, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      socket.setTimeout(200);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => resolve(false));
    });
    if (open) return;
    await Bun.sleep(100);
  }
  throw new Error(`Temp server did not open port ${port}`);
}

async function prepareServerDir(): Promise<{ dir: string; config: string; log: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "wired-faults-server-"));
  await mkdir(path.join(dir, "etc"), { recursive: true });
  await mkdir(path.join(dir, "files"), { recursive: true });
  for (const name of ["users", "groups", "news", "news.original"]) {
    try {
      await cp(path.join(SERVER_SOURCE, name), path.join(dir, name));
    } catch {
      // optional files
    }
  }
  await cp(path.join(SERVER_SOURCE, "etc", "certificate.pem"), path.join(dir, "etc", "certificate.pem"));
  await cp(path.join(SERVER_SOURCE, "etc", "wired.conf"), path.join(dir, "etc", "wired.conf"));
  return { dir, config: path.join(dir, "etc", "wired.conf"), log: path.join(dir, "wired.log") };
}

async function configureServer(configPath: string, port: number, newAccounts = "approval"): Promise<void> {
  let config = await readFile(configPath, "utf8");
  config = config.replace(/^port\s*=.*$/m, `port = ${port}`);
  config = config.replace(/^address\s*=.*$/m, "");
  config = config.replace(/^zeroconf\s*=.*$/m, "zeroconf = no");
  config = config.replace(/^new accounts\s*=.*$/m, `new accounts = ${newAccounts}`);
  config = config.replace(/^port\s*=.*$/m, `address = 127.0.0.1\nport = ${port}`);
  await writeFile(configPath, config);
}

function startServer(dir: string, configPath: string, logPath: string): ChildProcess {
  const child = spawn(SERVER_BIN, ["-4", "-D", "-d", dir, "-f", configPath, "-L", logPath], {
    stdio: "ignore",
  });
  return child;
}

async function stopServer(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

class TcpProxy {
  private server: Server;
  private sockets = new Set<Socket>();
  private armed = false;
  private dropResolve: (() => void) | undefined;
  port = 0;

  constructor(private readonly targetPort: number) {
    this.server = createNetServer((client) => {
      const upstream = createConnection({ host: "127.0.0.1", port: this.targetPort });
      this.sockets.add(client);
      this.sockets.add(upstream);
      client.setNoDelay(true);
      upstream.setNoDelay(true);
      let dropThisConnection = false;
      client.on("data", (chunk) => {
        upstream.write(chunk);
        if (this.armed) {
          this.armed = false;
          dropThisConnection = true;
          const resolve = this.dropResolve;
          this.dropResolve = undefined;
          setTimeout(() => {
            client.destroy();
            upstream.destroy();
            resolve?.();
          }, 25);
        }
      });
      upstream.on("data", (chunk) => {
        if (!dropThisConnection) client.write(chunk);
      });
      const close = (): void => {
        client.destroy();
        upstream.destroy();
        this.sockets.delete(client);
        this.sockets.delete(upstream);
      };
      client.on("error", close);
      upstream.on("error", close);
      client.on("close", close);
      upstream.on("close", close);
    });
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Proxy address missing");
    this.port = address.port;
  }

  armDrop(): Promise<void> {
    this.armed = true;
    return new Promise<void>((resolve) => {
      this.dropResolve = resolve;
    });
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

let admin: Rpc | undefined;
let low: Rpc | undefined;
let proxyRpc: Rpc | undefined;
let proxy: TcpProxy | undefined;
let serverProc: ChildProcess | undefined;
let serverDir: string | undefined;
let serverConfig: string | undefined;
let serverLog: string | undefined;
let serverPort = 0;
let lowCreated = false;
let boardId: string | undefined;
let accessBoardId: string | undefined;
let applicationLogin: string | undefined;
let applicationCreated = false;
let pendingApprovalRpc: Rpc | undefined;
let reuseLogin: string | undefined;
let reuseCodeId: string | undefined;
let reuseCodeCreated = false;
let reuseUserCreated = false;
const roots: string[] = [];

async function startIsolatedServer(newAccounts = "approval"): Promise<void> {
  await configureServer(serverConfig!, serverPort, newAccounts);
  serverProc = startServer(serverDir!, serverConfig!, serverLog!);
  await waitPort(serverPort);
}

try {
  step("start isolated copy of local test server");
  const prepared = await prepareServerDir();
  serverDir = prepared.dir;
  serverConfig = prepared.config;
  serverLog = prepared.log;
  serverPort = await freePort();
  await startIsolatedServer();
  const baseEnv = {
    WIRED_SERVER_URL: `wireds://127.0.0.1:${serverPort}`,
    WIRED_TRANSFER_PORT: String(serverPort + 1),
    WIRED_LOCAL_ROOT: "",
  };
  roots.push(await mkdtemp(path.join(tmpdir(), "wired-faults-admin-")));
  baseEnv.WIRED_LOCAL_ROOT = roots[roots.length - 1];
  admin = await connectRpc(baseEnv);
  const status = await waitReady(admin);
  check(status.protocol?.capabilities?.boards !== undefined, "isolated server lacks boards capability");
  check(status.connection.state === "ready", "isolated admin not ready");

  step("few-rights account");
  const lowRights = {
    invite: false,
    "approve-accounts": false,
    "change-password": false,
    "page-sysop": false,
    "answer-pages": false,
    "read-history": false,
    "read-latest": false,
    "style-text": false,
    "manage-boards": false,
    moderate: false,
    "read-boards": true,
    "start-topics": false,
    "write-replies": false,
  };
  await admin.call("wired_accounts", {
    action: "create_user",
    name: lowLogin,
    password: lowPassword,
    rights: lowRights,
  });
  lowCreated = true;
  roots.push(await mkdtemp(path.join(tmpdir(), "wired-faults-low-")));
  low = await connectRpc({
    ...baseEnv,
    WIRED_LOCAL_ROOT: roots[roots.length - 1],
    WIRED_USERNAME: lowLogin,
    WIRED_PASSWORD: lowPassword,
  });
  const lowStatus = await waitReady(low);
  check(lowStatus.self?.login === lowLogin, "low-rights user did not log in as expected");
  const effective = lowStatus.rights?.effective ?? [];
  check(effective.includes("read-boards"), "low-rights user lacks read-boards");
  check(!effective.includes("start-topics") && !effective.includes("write-replies"), "low-rights user has write rights");
  check(!effective.includes("manage-boards") && !effective.includes("moderate"), "low-rights user has moderation rights");

  step("wrong password and failed-login event log");
  const wrongPassword = await admin.call<any>(
    "wired_password",
    { old_password: `wrong-${suffix}`, new_password: `new-${suffix}` },
    { allowError: true },
  );
  check(
    serverErrorCode(wrongPassword) === 510 || serverErrorCode(wrongPassword) === 541,
    `wrong old password was not refused: ${JSON.stringify(wrongPassword)}`,
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    const bad = await connectRpc({
      ...baseEnv,
      WIRED_LOCAL_ROOT: roots[roots.length - 1],
      WIRED_USERNAME: lowLogin,
      WIRED_PASSWORD: `wrong-${lowPassword}`,
    });
    const badStatus = await bad.call<any>("wired_status", {});
    check(badStatus.connection?.state === "auth_failed", "wrong password login was not left unauthenticated");
    await bad.close();
  }
  const loginLog = await admin.call<any>("wired_event_log", { group: "logins", limit: 1 });
  const loginEvent = loginLog.events[0];
  check(loginEvent?.event === "login-failed", `latest login event is ${JSON.stringify(loginEvent)}`);
  check(Number(loginEvent.attributes?.count) >= 2, `login-failed count too low: ${JSON.stringify(loginEvent)}`);

  const board = await admin.call<any>("wired_boards", {
    action: "create",
    name: `Few rights ${suffix}`,
    about: "bad-condition test",
  });
  boardId = board.id;
  const lowBoard = (await low.call<any>("wired_boards", { action: "list" })).boards.find((b: any) => b.id === boardId);
  check(lowBoard !== undefined, "low-rights user cannot list open board");
  check(lowBoard.write !== true && lowBoard.answer !== true, "low-rights board reports write/answer");
  const deniedTopic = await low.call<any>("wired_board_write", { conversation: `b${boardId}`, text: "denied" }, { allowError: true });
  check(serverErrorCode(deniedTopic) === 516, "low-rights topic create was not refused with 516");
  const topic = await admin.call<any>("wired_board_write", { conversation: `b${boardId}`, title: "Rightful topic", text: "admin topic" });
  const lowRead = await low.call<any>("wired_entries", { action: "list", conversation: `t${topic.id}`, limit: 20 });
  check(lowRead.entries.some((entry: any) => entry.id === topic.id), "low-rights user cannot read board topic");
  const deniedReply = await low.call<any>("wired_board_write", { conversation: `t${topic.id}`, text: "denied reply" }, { allowError: true });
  check(serverErrorCode(deniedReply) === 516, "low-rights reply was not refused with 516");
  const deniedEdit = await low.call<any>("wired_entry_edit", { id: topic.id, text: "denied edit" }, { allowError: true });
  check(serverErrorCode(deniedEdit) === 516, "low-rights edit of another entry was not refused with 516");
  const lowMarkers = await low.call<any>("wired_entries", { action: "markers" });
  check(Array.isArray(lowMarkers.markers), "low-rights MARKERS failed");

  step("access removal while waiting for events");
  const accessBoard = await admin.call<any>("wired_boards", {
    action: "create",
    name: `Access cut ${suffix}`,
    closed: true,
    access: [{ kind: "user", name: lowLogin, read: true, topics: false, replies: false }],
  });
  accessBoardId = accessBoard.id;
  const accessTopic = await admin.call<any>("wired_board_write", {
    conversation: `b${accessBoardId}`,
    title: "Visible until revoked",
    text: "content",
  });
  const baseline = await low.call<any>("wired_events", { limit: 500, wait_ms: 0 });
  const pollPromise = low.call<any>("wired_events", {
    since: baseline.latest_cursor,
    wait_ms: 5000,
    limit: 100,
    types: ["board_removed"],
  });
  await Bun.sleep(250);
  const revoked = await admin.call<any>("wired_boards", {
    action: "edit",
    board_id: accessBoardId,
    access: [{ kind: "user", name: lowLogin, read: false, topics: false, replies: false }],
  });
  check(revoked.accepted === true, "revoking access failed");
  const poll = await pollPromise;
  check(poll.events.some((event: any) => event.type === "board_removed" && event.board === accessBoardId), "waiting client did not receive board_removed");
  const afterRevokeBoard = await low.call<any>("wired_entries", { action: "list", conversation: `b${accessBoardId}`, limit: 10 }, { allowError: true });
  check(serverErrorCode(afterRevokeBoard) === 540, "revoked board ENTRIES did not fail with 540");
  const afterRevokeTopic = await low.call<any>("wired_entries", { action: "list", conversation: `t${accessTopic.id}`, limit: 10 }, { allowError: true });
  check(serverErrorCode(afterRevokeTopic) === 540, "revoked topic ENTRIES did not fail with 540");
  const afterRevokeSeen = await low.call<any>("wired_seen", { conversation: `b${accessBoardId}`, id: "1" }, { allowError: true });
  check(serverErrorCode(afterRevokeSeen) === 540, "revoked SEEN did not fail with 540");

  step("lost connection during a tagged command");
  proxy = new TcpProxy(serverPort);
  await proxy.listen();
  roots.push(await mkdtemp(path.join(tmpdir(), "wired-faults-proxy-")));
  proxyRpc = await connectRpc({
    ...baseEnv,
    WIRED_SERVER_URL: `wireds://127.0.0.1:${proxy.port}`,
    WIRED_LOCAL_ROOT: roots[roots.length - 1],
  });
  await waitReady(proxyRpc);
  const lostText = `lost-${suffix}`;
  const dropped = proxy.armDrop();
  const pendingWrite = proxyRpc.raw("wired_board_write", { conversation: `t${topic.id}`, text: lostText });
  await dropped;
  const failedRaw = await pendingWrite;
  const failed = parse<any>(failedRaw);
  check(failedRaw.isError !== true, "outcome unknown was returned as a plain error");
  check(failed?.outcome === "unknown" && failed?.may_have_applied === true && failed?.retry_safe === false, `unexpected outcome-unknown result: ${JSON.stringify(failed)}`);
  check(failed?.command === "WRITE" && typeof failed?.how_to_check === "string" && failed.how_to_check.includes("wired_entries"), "outcome-unknown result lacks actionable how_to_check");
  check(failed?.error === undefined, "outcome-unknown result should not be the old error envelope");
  await waitReady(proxyRpc);
  const afterDrop = await admin.call<any>("wired_entries", { action: "list", conversation: `t${topic.id}`, limit: 50 });
  const lostApplied = afterDrop.entries.some((entry: any) => entry.text === lostText);
  const followText = `recovered-${suffix}`;
  const follow = await proxyRpc.call<any>("wired_board_write", { conversation: `t${topic.id}`, text: followText });
  check(typeof follow.id === "string", "write after reconnect failed");
  const afterFollow = await admin.call<any>("wired_entries", { action: "list", conversation: `t${topic.id}`, limit: 50 });
  check(afterFollow.entries.some((entry: any) => entry.text === followText), "write after reconnect not listed");
  process.stdout.write(`[e2e12-faults] dropped command applied=${lostApplied} (both outcomes valid by protocol)\n`);

  step("server stop and restart");
  const restartTopic = await admin.call<any>("wired_board_write", {
    conversation: `b${boardId}`,
    title: "Survives restart",
    text: "persisted content",
  });
  await stopServer(serverProc);
  serverProc = undefined;
  await Bun.sleep(400);
  await startIsolatedServer();
  const recovered = await waitReady(admin, 25000);
  check(recovered.connection.state === "ready" && recovered.protocol.extended === true, "admin did not recover after server restart");
  await waitReady(proxyRpc, 25000);
  const boardsAfterRestart = await admin.call<any>("wired_boards", { action: "list" });
  check(boardsAfterRestart.boards.some((b: any) => b.id === boardId), "board did not survive server restart");
  const restartEntries = await admin.call<any>("wired_entries", { action: "list", conversation: `t${restartTopic.id}`, limit: 20 });
  check(restartEntries.entries.some((entry: any) => entry.id === restartTopic.id), "topic did not survive server restart");
  const afterRestartWrite = await admin.call<any>("wired_board_write", { conversation: `t${restartTopic.id}`, text: `after-restart-${suffix}` });
  check(typeof afterRestartWrite.id === "string", "write after server restart failed");

  step("PAGE stored with active=false when no receiver is online");
  if (proxyRpc) {
    await proxyRpc.close();
    proxyRpc = undefined;
  }
  await Bun.sleep(300);
  const isolatedPageMessage = `page-${suffix}`;
  const isolatedPageSent = await admin.call<any>("wired_pages", { action: "send", message: isolatedPageMessage });
  check(isolatedPageSent.accepted === true && isolatedPageSent.stored === true, "isolated PAGE was not stored");
  check(isolatedPageSent.active === false, "isolated PAGE active was not false without an online receiver");
  const isolatedPages = await admin.call<any>("wired_pages", { action: "list" });
  const isolatedPage = isolatedPages.pages.find((item: any) => item.message === isolatedPageMessage);
  check(isolatedPage !== undefined, "isolated PAGE missing from PAGES");
  await admin.call("wired_pages", { action: "delete", page_id: isolatedPage.id });
  const isolatedDeleteAgain = await admin.call<any>("wired_pages", { action: "delete", page_id: isolatedPage.id });
  check(isolatedDeleteAgain.accepted === true, "deleting already gone isolated page did not succeed");

  step("account approval flow");
  applicationLogin = `mcpapp-${suffix}`;
  const applicationPassword = `pw-app-${suffix}`;
  const registered = await admin.call<any>("wired_register", {
    login: applicationLogin,
    password: applicationPassword,
    text: `Please approve ${suffix}`,
  });
  check(registered.waiting === true && registered.registered === false, "REGISTER approval did not wait");
  const applicationEvent = await waitForEvent(
    admin,
    (event) => event.type === "application" && event.application?.login === applicationLogin,
    "641 application event",
  );
  check(applicationEvent.application.text === `Please approve ${suffix}`, "641 application text mismatch");
  const pendingRoot = await mkdtemp(path.join(tmpdir(), "wired-faults-pending-"));
  roots.push(pendingRoot);
  pendingApprovalRpc = await connectRpc({
    ...baseEnv,
    WIRED_LOCAL_ROOT: pendingRoot,
    WIRED_USERNAME: applicationLogin,
    WIRED_PASSWORD: applicationPassword,
  });
  const pendingStatus = await pendingApprovalRpc.call<any>("wired_status", {});
  check(pendingStatus.connection.state === "auth_failed", "waiting applicant was not left unauthenticated");
  check(Number(pendingStatus.connection.last_error?.code) === 545, "waiting applicant error was not 545");
  await pendingApprovalRpc.close();
  pendingApprovalRpc = undefined;
  const applicationList = await admin.call<any>("wired_applications", { action: "list" });
  check(applicationList.applications.some((app: any) => app.login === applicationLogin && app.text === `Please approve ${suffix}`), "APPLICATIONS missing waiting application");
  await admin.call("wired_applications", { action: "decide", login: applicationLogin, approve: true });
  applicationCreated = true;
  const approvedRoot = await mkdtemp(path.join(tmpdir(), "wired-faults-approved-"));
  roots.push(approvedRoot);
  const approvedRpc = await connectRpc({
    ...baseEnv,
    WIRED_LOCAL_ROOT: approvedRoot,
    WIRED_USERNAME: applicationLogin,
    WIRED_PASSWORD: applicationPassword,
  });
  const approvedStatus = await waitReady(approvedRpc);
  check(approvedStatus.self?.login === applicationLogin, "approved application could not log in");
  await approvedRpc.close();

  step("invitation code reuse");
  await stopServer(serverProc);
  serverProc = undefined;
  await startIsolatedServer("invite");
  await waitReady(admin, 25000);
  const reuseCode = await admin.call<any>("wired_codes", { action: "create", note: `reuse-${suffix}` });
  reuseCodeId = reuseCode.id;
  reuseCodeCreated = true;
  reuseLogin = `mcpreuse-${suffix}`;
  const reg = await admin.call<any>("wired_register", {
    login: reuseLogin,
    password: `pw-reuse-${suffix}`,
    code: reuseCode.code,
  });
  check(reg.registered === true, `invite registration failed: ${JSON.stringify(reg)}`);
  reuseUserCreated = true;
  const reused = await admin.call<any>(
    "wired_register",
    { login: `mcpreuse2-${suffix}`, password: `pw-reuse2-${suffix}`, code: reuseCode.code },
    { allowError: true },
  );
  const reusedCode = serverErrorCode(reused);
  check(reusedCode === 543 || reusedCode === 541, `reused code returned ${String(reusedCode)}: ${JSON.stringify(reused)}`);
  if (reusedCode === 543) check(reused.error?.details?.retry === undefined, "reused code should be 543 without retry");

  step("cleanup isolated server");
  if (accessBoardId) await admin.call("wired_boards", { action: "delete", board_id: accessBoardId });
  accessBoardId = undefined;
  if (boardId) await admin.call("wired_boards", { action: "delete", board_id: boardId });
  boardId = undefined;
  if (lowCreated) await admin.call("wired_accounts", { action: "delete_user", name: lowLogin });
  lowCreated = false;
  if (applicationCreated && applicationLogin) await admin.call("wired_accounts", { action: "delete_user", name: applicationLogin });
  applicationCreated = false;
  if (reuseUserCreated && reuseLogin) await admin.call("wired_accounts", { action: "delete_user", name: reuseLogin });
  reuseUserCreated = false;
  if (reuseCodeCreated && reuseCodeId) {
    try {
      await admin.call("wired_codes", { action: "delete", code_id: reuseCodeId });
    } catch {}
  }
  reuseCodeCreated = false;
  process.stdout.write(`[e2e12-faults] PASS (${checks} assertions)\n`);
} catch (error) {
  process.stderr.write(`[e2e12-faults] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (admin) {
    try {
      if (accessBoardId) await admin.call("wired_boards", { action: "delete", board_id: accessBoardId });
    } catch {}
    try {
      if (boardId) await admin.call("wired_boards", { action: "delete", board_id: boardId });
    } catch {}
    try {
      if (lowCreated) await admin.call("wired_accounts", { action: "delete_user", name: lowLogin });
    } catch {}
    try {
      if (applicationCreated && applicationLogin) await admin.call("wired_accounts", { action: "delete_user", name: applicationLogin });
    } catch {}
    try {
      if (reuseUserCreated && reuseLogin) await admin.call("wired_accounts", { action: "delete_user", name: reuseLogin });
    } catch {}
    try {
      if (reuseCodeCreated && reuseCodeId) await admin.call("wired_codes", { action: "delete", code_id: reuseCodeId });
    } catch {}
    await admin.close();
  }
  if (low) await low.close();
  if (pendingApprovalRpc) await pendingApprovalRpc.close();
  if (proxyRpc) await proxyRpc.close();
  if (proxy) await proxy.close();
  await stopServer(serverProc);
  for (const root of roots) await rm(root, { recursive: true, force: true });
  if (serverDir) await rm(serverDir, { recursive: true, force: true });
}
