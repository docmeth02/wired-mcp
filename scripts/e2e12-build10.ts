#!/usr/bin/env bun
/**
 * Live Wired 1.2 Build 10 transfer-ticket test.
 *
 * Usage: WIRED_ENV_FILE=.env2 bun run test:e2e12-build10
 * Uses the local test server; creates and removes a temp remote folder.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WiredClient, wiredChecksumForFile, WiredError } from "@wired/client";
import { APP_NAME, APP_VERSION } from "../src/constants.ts";
import { loadConfig } from "../src/config.ts";
import { LocalSandbox } from "../src/local-files.ts";
import { uploadFile } from "../src/transfers.ts";

const suffix = `${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const remoteDir = `/mcp10-${suffix}`;
let checks = 0;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
  checks++;
}
function step(name: string): void {
  process.stdout.write(`[e2e12-build10] ${name}\n`);
}

async function expectServerError(action: () => Promise<unknown>, code: number, description: string): Promise<void> {
  try {
    await action();
  } catch (error) {
    check(error instanceof WiredError && error.serverCode === code, `${description}: got ${(error as WiredError).message}`);
    return;
  }
  throw new Error(`Assertion failed: ${description}: unexpectedly succeeded`);
}

const config = loadConfig(process.env, { loadDotEnv: true });
const client = new WiredClient(config, { name: APP_NAME, version: APP_VERSION });
const localRoot = await mkdtemp(path.join(tmpdir(), "wired-mcp-build10-"));
const sandbox = new LocalSandbox(localRoot);
let folderCreated = false;

try {
  client.start();
  await client.waitUntilReady(15000);
  const status = client.statusSnapshot() as { protocol?: { extended?: boolean } };
  check(status.protocol?.extended === true, "server did not negotiate Wired 1.2");

  step("create temporary folder and upload");
  await client.fence("FOLDER", [remoteDir]);
  folderCreated = true;

  const data = Buffer.from(`build10-${suffix}`);
  const localName = "ticket.bin";
  const localPath = path.join(localRoot, localName);
  await writeFile(localPath, data);
  const checksum = await wiredChecksumForFile(localPath);
  const remotePath = `${remoteDir}/${localName}`;

  step("release an unused PUT ticket before retrying the same path");
  const first = await client.requestTransfer("put", {
    path: remotePath,
    size: checksum.size,
    checksum: checksum.checksum,
  });
  check(typeof first.hash === "string" && first.hash.length > 0, "PUT ticket missing hash");

  await expectServerError(
    () =>
      client.requestTransfer("put", {
        path: remotePath,
        size: checksum.size,
        checksum: checksum.checksum,
      }),
    500,
    "second PUT while first ticket is unused",
  );

  await client.releaseTransferTicket(first.hash, first.tag);
  await Bun.sleep(250);

  const second = await client.requestTransfer("put", {
    path: remotePath,
    size: checksum.size,
    checksum: checksum.checksum,
  });
  check(second.hash !== first.hash, "retry after release did not receive a fresh ticket");
  await client.releaseTransferTicket(second.hash, second.tag);
  await Bun.sleep(150);

  step("upload once and reject a duplicate with a 405 error");
  const uploaded = await uploadFile(client, sandbox, { localPath: localName, remotePath });
  check(uploaded.size === data.length && uploaded.checksum_verified === true, "upload failed");
  await expectServerError(
    () => uploadFile(client, sandbox, { localPath: localName, remotePath }),
    521,
    "duplicate upload must fail on 405, not verify the existing file",
  );

  step("cleanup");
  await client.fence("DELETE", [remoteDir]);
  folderCreated = false;
  await expectServerError(
    () => client.stat(remoteDir),
    520,
    "temp folder still exists after cleanup",
  );
} finally {
  if (folderCreated) {
    try {
      await client.fence("DELETE", [remoteDir]);
    } catch {
      // best effort cleanup
    }
  }
  client.stop();
  await rm(localRoot, { recursive: true, force: true });
}

process.stdout.write(`[e2e12-build10] PASS (${checks} assertions)\n`);
