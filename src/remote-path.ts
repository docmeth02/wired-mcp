import path from "node:path";
import { EOT_CHAR, FS_CHAR } from "./constants.ts";
import { WiredError } from "./errors.ts";

export function normalizeRemotePath(input: string): string {
  if (typeof input !== "string" || input.trim() === "") {
    throw new WiredError("INVALID_ARGUMENT", "Remote path is empty");
  }
  if (input.includes("\0") || input.includes(EOT_CHAR) || input.includes(FS_CHAR)) {
    throw new WiredError("INVALID_ARGUMENT", "Remote path contains a forbidden control character");
  }
  let value = input.trim();
  if (!value.startsWith("/")) value = `/${value}`;
  const normalized = path.posix.normalize(value);
  if (normalized.length > 1 && normalized.endsWith("/")) return normalized.replace(/\/+$/, "");
  return normalized;
}

export function remoteBasename(input: string): string {
  const normalized = normalizeRemotePath(input);
  const base = path.posix.basename(normalized);
  if (!base || base === "/" || base === "." || base === "..") {
    throw new WiredError("INVALID_ARGUMENT", `Remote path has no filename: ${input}`);
  }
  return base;
}
