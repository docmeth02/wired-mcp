import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { guessMimeType, wiredChecksumForFile } from "../src/checksum.ts";
import { CHECKSUM_SIZE } from "../src/constants.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "wired-checksum-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("wiredChecksumForFile", () => {
  test("hashes the whole small file", async () => {
    const data = Buffer.from("hello wired\n");
    const file = path.join(dir, "small.bin");
    await writeFile(file, data);
    const result = await wiredChecksumForFile(file);
    expect(result.size).toBe(data.length);
    expect(result.hashedBytes).toBe(data.length);
    expect(result.checksum).toBe(createHash("sha1").update(data).digest("hex"));
  });

  test("hashes only the first 1 MiB of a large file", async () => {
    const data = Buffer.alloc(CHECKSUM_SIZE + 12345);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31 + 7) & 0xff;
    const file = path.join(dir, "large.bin");
    await writeFile(file, data);
    const result = await wiredChecksumForFile(file);
    expect(result.size).toBe(data.length);
    expect(result.hashedBytes).toBe(CHECKSUM_SIZE);
    expect(result.checksum).toBe(createHash("sha1").update(data.subarray(0, CHECKSUM_SIZE)).digest("hex"));
    expect(result.checksum).not.toBe(createHash("sha1").update(data).digest("hex"));
  });

  test("hashes empty file as SHA-1 of empty input", async () => {
    const file = path.join(dir, "empty.bin");
    await writeFile(file, Buffer.alloc(0));
    const result = await wiredChecksumForFile(file);
    expect(result).toEqual({ checksum: createHash("sha1").digest("hex"), size: 0, hashedBytes: 0 });
  });
});

describe("guessMimeType", () => {
  test("detects common image signatures", () => {
    expect(guessMimeType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(guessMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(guessMimeType(Buffer.from("GIF89a"))).toBe("image/gif");
    expect(guessMimeType(Buffer.from("RIFF1234WEBP"))).toBe("image/webp");
    expect(guessMimeType(Buffer.from("random data"))).toBe("application/octet-stream");
  });
});
