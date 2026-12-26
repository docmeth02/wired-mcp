import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "../src/local-files.ts";
import { WiredError } from "../src/errors.ts";

let base: string;
let root: string;
let sandbox: LocalSandbox;
let outside: string;

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), "wired-sandbox-"));
  root = path.join(base, "root");
  outside = path.join(base, "outside");
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  sandbox = new LocalSandbox(root);
  await writeFile(path.join(root, "inside.txt"), "inside");
  await writeFile(path.join(outside, "secret.txt"), "secret");
  await symlink(path.join(outside, "secret.txt"), path.join(root, "escape-link"));
  await symlink(path.join(root, "inside.txt"), path.join(root, "inside-link"));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("LocalSandbox", () => {
  test("resolves existing files inside the root, including safe symlinks", async () => {
    const rel = await sandbox.existingFile("inside.txt");
    expect(rel.realPath).toBe(await realpath(path.join(root, "inside.txt")));
    expect(rel.size).toBe(6);
    const abs = await sandbox.existingFile(path.join(root, "inside.txt"));
    expect(abs.relativePath).toBe("inside.txt");
    const link = await sandbox.existingFile("inside-link");
    expect(link.realPath).toBe(await realpath(path.join(root, "inside.txt")));
  });

  test("rejects traversal, outside absolute paths, symlink escapes, directories and missing files", async () => {
    await expect(sandbox.existingFile("../outside/secret.txt")).rejects.toThrow(WiredError);
    await expect(sandbox.existingFile(path.join(outside, "secret.txt"))).rejects.toThrow(WiredError);
    await expect(sandbox.existingFile("escape-link")).rejects.toThrow(WiredError);
    await expect(sandbox.existingFile(".")).rejects.toThrow(WiredError);
    await expect(sandbox.existingFile("missing.txt")).rejects.toThrow(WiredError);
  });

  test("creates download target parents inside root and computes part path", async () => {
    const target = await sandbox.downloadTarget("nested/dir/file.bin", false);
    const rootReal = await realpath(root);
    expect(target.finalPath).toBe(path.join(rootReal, "nested/dir/file.bin"));
    expect(target.partPath).toBe(`${target.finalPath}.part`);
    expect(target.relativePath).toBe("nested/dir/file.bin");
  });

  test("enforces overwrite on existing final and rejects directories", async () => {
    await writeFile(path.join(root, "existing.bin"), "old");
    await expect(sandbox.downloadTarget("existing.bin", false)).rejects.toThrow(/already exists/);
    const overwrite = await sandbox.downloadTarget("existing.bin", true);
    expect(overwrite.finalPath.endsWith("existing.bin")).toBe(true);
    await mkdir(path.join(root, "adir"));
    await expect(sandbox.downloadTarget("adir", true)).rejects.toThrow(/directory/);
  });

  test("rejects destinations escaping the root and symlinked partial files", async () => {
    await expect(sandbox.downloadTarget("../outside/x.bin", true)).rejects.toThrow(WiredError);
    await expect(sandbox.downloadTarget(path.join(outside, "x.bin"), true)).rejects.toThrow(WiredError);
    await symlink(path.join(outside, "secret.txt"), path.join(root, "part.bin.part"));
    await expect(sandbox.downloadTarget("part.bin", true)).rejects.toThrow(/regular file/);
  });
});
