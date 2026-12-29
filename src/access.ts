import { WiredError, type OutgoingAttribute, type WiredClient } from "@wired/client";
import type { WiredConfig } from "./config.ts";

/** Wired client running on the MCP configuration, which adds the sandbox root and permission flags. */
export type McpClient = WiredClient<WiredConfig>;

export type PermissionKind = "write" | "delete" | "rights";

const PERMISSION_ENV: Record<PermissionKind, string> = {
  write: "WIRED_ALLOW_WRITE",
  delete: "WIRED_ALLOW_DELETE",
  rights: "WIRED_ALLOW_RIGHTS",
};

/** Reading is always available; writes, deletions and rights changes need explicit opt-in. */
export function requirePermission(client: McpClient, kind: PermissionKind, action: string): void {
  if (!client.config.permissions[kind]) {
    throw new WiredError(
      "PERMISSION_DENIED",
      `Action ${action} is disabled: enable it with ${PERMISSION_ENV[kind]}=1`,
    );
  }
}

function hasForbiddenTextChars(text: string, allowNewlines: boolean): string | undefined {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0) return "NUL";
    if (allowNewlines && (code === 0x0a || code === 0x09)) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
    }
    if (code === 0x2028 || code === 0x2029) return `U+${code.toString(16).toUpperCase()}`;
  }
  return undefined;
}

/** Normalize line endings and enforce Wired 1.2 TEXT/LINE rules when negotiated. */
export function prepareText(
  client: McpClient,
  value: string,
  what: string,
  options?: { allowEmpty?: boolean; kind?: "text" | "line"; maxBytes?: number },
): string {
  const allowEmpty = options?.allowEmpty === true;
  const kind = options?.kind ?? "text";
  let text = value;
  if (client.isExtended) {
    if (kind === "text") text = text.replace(/\r\n?/g, "\n");
    const forbidden = hasForbiddenTextChars(text, kind === "text");
    if (forbidden !== undefined) {
      throw new WiredError("INVALID_ARGUMENT", `${what} contains forbidden character ${forbidden}`);
    }
    if (kind === "line" && (text.includes("\n") || text.includes("\t"))) {
      throw new WiredError("INVALID_ARGUMENT", `${what} must be a single line without tab or newline`);
    }
  } else if (value.includes("\0")) {
    throw new WiredError("INVALID_ARGUMENT", `${what} must not contain NUL`);
  }
  if (!allowEmpty && (text.length === 0 || (kind === "text" && text.replace(/\n/g, "").length === 0))) {
    throw new WiredError("INVALID_ARGUMENT", `${what} must not be empty`);
  }
  const maxBytes = options?.maxBytes ?? client.maxTextBytes;
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new WiredError("INVALID_ARGUMENT", `${what} exceeds the server's ${maxBytes}-byte text limit`);
  }
  return text;
}

export function styleAttributes(client: McpClient, text: string, style: string | undefined): OutgoingAttribute[] {
  if (style === undefined || style === "") return [];
  if (!client.isExtended || !client.hasCapability("style")) {
    throw new WiredError("CAPABILITY_UNAVAILABLE", "Formatted text needs Wired 1.2 style support from the server");
  }
  if (Buffer.byteLength(style, "utf8") > 16384) {
    throw new WiredError("INVALID_ARGUMENT", "style exceeds 16384 bytes");
  }
  if (text.length === 0) {
    throw new WiredError("INVALID_ARGUMENT", "style needs non-empty text");
  }
  return [["style", style]];
}

export function textAttribute(key: string, value: string): OutgoingAttribute {
  return [key, value];
}
