import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { CHECKSUM_SIZE } from "./constants.ts";

export function sha1Hex(data: Buffer | string): string {
  return createHash("sha1").update(data).digest("hex");
}

/** The Wired checksum is SHA-1 of the first 1 MiB (or the whole file if smaller). */
export async function wiredChecksumForFile(filePath: string): Promise<{ checksum: string; size: number; hashedBytes: number }> {
  const handle = await open(filePath, "r");
  try {
    const stats = await handle.stat();
    const size = stats.size;
    const length = Math.min(size, CHECKSUM_SIZE);
    const hash = createHash("sha1");
    let remaining = length;
    let position = 0;
    const chunk = Buffer.allocUnsafe(Math.min(65536, Math.max(1, length)));
    while (remaining > 0) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, remaining), position);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
      remaining -= bytesRead;
    }
    return { checksum: hash.digest("hex"), size, hashedBytes: position };
  } finally {
    await handle.close();
  }
}

/** Wired password token: lowercase hex SHA-1 of UTF-8 password, or empty for an empty password. */
export function passwordToken(password: string): string {
  if (password.length === 0) return "";
  return sha1Hex(Buffer.from(password, "utf8"));
}

export function guessMimeType(data: Buffer): string {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 6 && (data.subarray(0, 6).toString("ascii") === "GIF87a" || data.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return "image/gif";
  }
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (data.length >= 12 && data.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = data.subarray(8, 12).toString("ascii").toLowerCase();
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) return "image/heic";
  }
  if (data.length >= 4 && data.subarray(0, 4).toString("ascii") === "icns") return "image/icns";
  return "application/octet-stream";
}
