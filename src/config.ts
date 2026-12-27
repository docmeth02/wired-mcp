import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WiredError } from "./errors.ts";

export interface WiredConfig {
  serverUrl: string;
  host: string;
  port: number;
  transferPort: number;
  username: string;
  password: string;
  localRoot: string;
  envFile?: string;
  tls: {
    caFile?: string;
    ca?: string;
    fingerprintSha256?: string;
    fingerprintFile?: string;
    insecure: boolean;
    serverName?: string;
  };
  nick: string;
  status: string;
  heartbeatMs: number;
  keepActiveMs: number;
  eventBuffer: number;
  connectTimeoutMs: number;
  loginTimeoutMs: number;
  commandTimeoutMs: number;
  transferIdleTimeoutMs: number;
  debug: boolean;
  permissions: {
    write: boolean;
    delete: boolean;
    rights: boolean;
  };
}

function parseEnvFile(envFile: string): Record<string, string> | undefined {
  if (!existsSync(envFile)) return undefined;
  let contents: string;
  try {
    contents = readFileSync(envFile, "utf8");
  } catch {
    return undefined;
  }
  const values: Record<string, string> = {};
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function loadDotEnvFallback(env: NodeJS.ProcessEnv): string | undefined {
  const moduleRoot = fileURLToPath(new URL("..", import.meta.url));
  const defaultFiles = [path.resolve(process.cwd(), ".env"), path.join(moduleRoot, ".env")];
  const selectedName = env.WIRED_ENV_FILE?.trim();
  if (selectedName) {
    const cwdCandidate = path.resolve(process.cwd(), selectedName);
    const moduleCandidate = path.isAbsolute(selectedName) ? cwdCandidate : path.join(moduleRoot, selectedName);
    const selectedPath = existsSync(cwdCandidate) ? cwdCandidate : moduleCandidate;
    const selectedValues = parseEnvFile(selectedPath);
    if (!selectedValues) {
      throw new WiredError("CONFIG_ERROR", `WIRED_ENV_FILE is set but cannot be read: ${selectedName}`);
    }
    // Bun auto-loads the default .env into process.env before this code runs. Values that still
    // match the default .env are treated as fallback values, so the explicitly selected file wins;
    // genuinely explicit environment overrides (different from .env) keep precedence.
    const defaults: Record<string, string> = {};
    for (const file of defaultFiles) {
      const values = parseEnvFile(file);
      if (!values) continue;
      for (const [key, value] of Object.entries(values)) {
        if (defaults[key] === undefined) defaults[key] = value;
      }
    }
    for (const [key, value] of Object.entries(selectedValues)) {
      const current = env[key];
      if (current === undefined || current === defaults[key]) env[key] = value;
    }
    return selectedPath;
  }
  let loadedPath: string | undefined;
  for (const file of defaultFiles) {
    const values = parseEnvFile(file);
    if (!values) continue;
    loadedPath ??= file;
    for (const [key, value] of Object.entries(values)) {
      if (env[key] === undefined) env[key] = value;
    }
  }
  return loadedPath;
}

function parseBool(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function parseIntEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new WiredError("CONFIG_ERROR", `${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function parseServerUrl(raw: string): { host: string; port: number } {
  let input = raw.trim();
  if (!input) throw new WiredError("CONFIG_ERROR", "WIRED_SERVER_URL is not set");
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input)) input = `wired://${input}`;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new WiredError("CONFIG_ERROR", `WIRED_SERVER_URL is not a valid URL: ${raw}`);
  }
  if (!["wired:", "wireds:", "tls:"].includes(url.protocol)) {
    throw new WiredError("CONFIG_ERROR", `Unsupported WIRED_SERVER_URL scheme: ${url.protocol}`);
  }
  if (!url.hostname) throw new WiredError("CONFIG_ERROR", "WIRED_SERVER_URL has no host");
  if (url.pathname && url.pathname !== "/") {
    throw new WiredError("CONFIG_ERROR", "WIRED_SERVER_URL must not contain a path");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port ? Number(url.port) : 2000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new WiredError("CONFIG_ERROR", "WIRED_SERVER_URL has an invalid port");
  }
  return { host, port };
}

export function normalizeFingerprint(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let s = value.trim().toLowerCase();
  s = s.replace(/^sha256:/, "").replace(/[\s:]/g, "");
  if (!/^[0-9a-f]{64}$/.test(s)) {
    throw new WiredError("CONFIG_ERROR", "WIRED_TLS_FINGERPRINT must be a SHA-256 hex fingerprint");
  }
  return s;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, options?: { loadDotEnv?: boolean }): WiredConfig {
  const envFile = options?.loadDotEnv ? loadDotEnvFallback(env) : undefined;

  const rawUrl = env.WIRED_SERVER_URL ?? "";
  const { host, port } = parseServerUrl(rawUrl);
  const transferPort = parseIntEnv(
    { WIRED_TRANSFER_PORT: env.WIRED_TRANSFER_PORT },
    "WIRED_TRANSFER_PORT",
    port + 1,
    1,
    65535,
  );

  const username = (env.WIRED_USERNAME ?? "").trim() || "guest";
  let password = env.WIRED_PASSWORD ?? "";
  if (env.WIRED_PASSWORD_FILE) {
    try {
      password = readFileSync(env.WIRED_PASSWORD_FILE, "utf8").replace(/\r?\n$/, "");
    } catch (error) {
      throw new WiredError("CONFIG_ERROR", `Cannot read WIRED_PASSWORD_FILE: ${(error as Error).message}`);
    }
  }

  let caFile = env.WIRED_TLS_CA?.trim() || undefined;
  if (caFile && !existsSync(caFile)) throw new WiredError("CONFIG_ERROR", `WIRED_TLS_CA file does not exist: ${caFile}`);
  const ca = caFile ? readFileSync(caFile, "utf8") : undefined;

  const localRoot = path.resolve(
    (env.WIRED_LOCAL_ROOT ?? "").trim() || path.join(homedir(), ".wired-mcp"),
  );
  mkdirSync(localRoot, { recursive: true });

  const fingerprintFile = env.WIRED_TLS_FINGERPRINT_FILE?.trim() || undefined;
  let fingerprintRaw = env.WIRED_TLS_FINGERPRINT;
  if (fingerprintFile) {
    try {
      fingerprintRaw = readFileSync(fingerprintFile, "utf8");
    } catch (error) {
      throw new WiredError("CONFIG_ERROR", `Cannot read WIRED_TLS_FINGERPRINT_FILE: ${(error as Error).message}`);
    }
  }

  const heartbeatMs = parseIntEnv(env, "WIRED_HEARTBEAT_MS", 30000, 0, 3600000);
  const keepActiveMs = parseIntEnv(env, "WIRED_KEEP_ACTIVE_MS", 0, 0, 3600000);
  const eventBuffer = parseIntEnv(env, "WIRED_EVENT_BUFFER", 1024, 16, 10000);
  const commandTimeoutMs = parseIntEnv(env, "WIRED_COMMAND_TIMEOUT_MS", 60000, 1000, 3600000);
  const connectTimeoutMs = parseIntEnv(env, "WIRED_CONNECT_TIMEOUT_MS", 10000, 1000, 120000);
  const loginTimeoutMs = parseIntEnv(env, "WIRED_LOGIN_TIMEOUT_MS", 15000, 1000, 120000);
  const transferIdleTimeoutMs = parseIntEnv(env, "WIRED_TRANSFER_IDLE_TIMEOUT_MS", 60000, 5000, 3600000);

  const nick = (env.WIRED_NICK ?? "").trim() || username;
  const status = env.WIRED_STATUS ?? "wired-mcp";

  return {
    serverUrl: rawUrl.trim(),
    host,
    port,
    transferPort,
    username,
    password,
    localRoot,
    ...(envFile ? { envFile } : {}),
    tls: {
      caFile,
      ca,
      fingerprintSha256: normalizeFingerprint(fingerprintRaw),
      ...(fingerprintFile ? { fingerprintFile } : {}),
      insecure: parseBool(env.WIRED_TLS_INSECURE),
      serverName: env.WIRED_SERVER_NAME?.trim() || undefined,
    },
    nick,
    status,
    heartbeatMs,
    keepActiveMs,
    eventBuffer,
    connectTimeoutMs,
    loginTimeoutMs,
    commandTimeoutMs,
    transferIdleTimeoutMs,
    debug: parseBool(env.WIRED_DEBUG),
    permissions: {
      write: parseBool(env.WIRED_ALLOW_WRITE),
      delete: parseBool(env.WIRED_ALLOW_DELETE),
      rights: parseBool(env.WIRED_ALLOW_RIGHTS),
    },
  };
}

/** Persist an explicitly confirmed server certificate pin to the configured pin file or env file. */
export function persistTlsFingerprint(config: WiredConfig, fingerprint: string): string {
  const normalized = normalizeFingerprint(fingerprint);
  if (!normalized) throw new WiredError("CONFIG_ERROR", "Invalid certificate fingerprint");
  const target = config.tls.fingerprintFile ?? config.envFile;
  if (!target) {
    throw new WiredError(
      "CONFIG_ERROR",
      "No writable pin location: set WIRED_TLS_FINGERPRINT_FILE or WIRED_ENV_FILE before accepting a new certificate",
    );
  }
  let mode = 0o600;
  try {
    mode = statSync(target).mode & 0o777;
  } catch {
    // New file.
  }
  if (config.tls.fingerprintFile) {
    const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(temp, `sha256:${normalized}\n`, { mode });
    chmodSync(temp, mode);
    renameSync(temp, target);
    return target;
  }
  const original = readFileSync(target, "utf8");
  const lines = original.split(/\r?\n/);
  let replaced = false;
  const updated = lines.map((line) => {
    if (/^\s*WIRED_TLS_FINGERPRINT\s*=/.test(line)) {
      replaced = true;
      return `WIRED_TLS_FINGERPRINT=sha256:${normalized}`;
    }
    return line;
  });
  if (!replaced) {
    if (updated.length > 0 && updated[updated.length - 1] === "") updated[updated.length - 1] = `WIRED_TLS_FINGERPRINT=sha256:${normalized}`;
    else updated.push(`WIRED_TLS_FINGERPRINT=sha256:${normalized}`);
  }
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, updated.join("\n"), { mode });
  chmodSync(temp, mode);
  renameSync(temp, target);
  return target;
}
