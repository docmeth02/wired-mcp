export interface ParsedInviteLink {
  host: string;
  port: number;
  code: string;
}

export interface BuiltInviteLink {
  link?: string;
  omitted_reason?: string;
}

/** Treat codes from strangers as untrusted text: remove control characters and cut after 40 characters. */
export function sanitizeInviteCode(input: string): string {
  const cleaned = input.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
  return Array.from(cleaned).slice(0, 40).join("");
}

/**
 * Parse wired://host[:port]/?invite=CODE.
 * The first invite query item counts; other query items and URL userinfo before the host are ignored.
 */
export function parseInviteLink(input: string): ParsedInviteLink | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "wired:") return undefined;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) return undefined;
  const port = url.port === "" ? 2000 : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const rawCode = url.searchParams.getAll("invite")[0];
  if (rawCode === undefined) return undefined;
  const code = sanitizeInviteCode(rawCode);
  if (!code) return undefined;
  return { host, port, code };
}

/** Whether a hostname is plausibly reachable by other people rather than loopback/private/local. */
export function isReachableInviteHost(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!value) return false;
  if (value === "localhost" || value.endsWith(".localhost") || value.endsWith(".local")) return false;
  if (value.endsWith(".internal") || value.endsWith(".home.arpa")) return false;

  const ipv4 = value.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((octet) => octet > 255)) return false;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    return true;
  }

  if (value.includes(":")) {
    if (value === "::" || value === "::1") return false;
    if (value.startsWith("fe80:") || value.startsWith("fc") || value.startsWith("fd")) return false;
    if (value.startsWith("::ffff:")) {
      const mapped = value.slice("::ffff:".length);
      return isReachableInviteHost(mapped);
    }
    const firstGroup = value.split(":")[0] ?? "";
    if (firstGroup) {
      const first = Number.parseInt(firstGroup, 16);
      if (Number.isFinite(first) && ((first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00)) return false;
    }
    return true;
  }

  return true;
}

export function buildInviteLink(host: string, port: number, code: string): BuiltInviteLink {
  const sanitized = sanitizeInviteCode(code);
  if (!sanitized) return { omitted_reason: "Invitation code is empty; no link was built." };
  const cleanHost = host.trim().replace(/^\[|\]$/g, "");
  if (!cleanHost) return { omitted_reason: "No server host is available; no link was built." };
  if (!isReachableInviteHost(cleanHost)) {
    return {
      omitted_reason: `Host "${cleanHost}" looks local or private and is not useful to other people; no link was built.`,
    };
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { omitted_reason: "Server port is invalid; no link was built." };
  }
  const hostPart = cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost;
  const portPart = port === 2000 ? "" : `:${port}`;
  return { link: `wired://${hostPart}${portPart}/?invite=${encodeURIComponent(sanitized)}` };
}
