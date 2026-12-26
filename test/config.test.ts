import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, normalizeFingerprint } from "../src/config.ts";
import { WiredError } from "../src/errors.ts";

let tempDir: string;

async function makeTemp(): Promise<string> {
  if (!tempDir) tempDir = await mkdtemp(path.join(tmpdir(), "wired-config-"));
  return tempDir;
}
afterAll(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

describe("normalizeFingerprint", () => {
  test("accepts sha256 prefix, colons and uppercase; rejects invalid", () => {
    const fp = "46DDB543257417825B704160931852CE09A256F37EEB2EFA427482D721071DA4";
    expect(normalizeFingerprint(`sha256:${fp}`)).toBe(fp.toLowerCase());
    expect(normalizeFingerprint(fp.match(/.{2}/g)!.join(":"))).toBe(fp.toLowerCase());
    expect(normalizeFingerprint(undefined)).toBeUndefined();
    expect(() => normalizeFingerprint("abc")).toThrow(WiredError);
  });
});

describe("loadConfig", () => {
  test("parses bare host, defaults port 2000, transfer port +1 and credentials", async () => {
    const dir = await makeTemp();
    const local = path.join(dir, "local");
    const cfg = loadConfig({
      WIRED_SERVER_URL: "wired.example.org",
      WIRED_USERNAME: "alice",
      WIRED_PASSWORD: "secret",
      WIRED_LOCAL_ROOT: local,
    });
    expect(cfg.host).toBe("wired.example.org");
    expect(cfg.port).toBe(2000);
    expect(cfg.transferPort).toBe(2001);
    expect(cfg.username).toBe("alice");
    expect(cfg.password).toBe("secret");
    expect(cfg.localRoot).toBe(local);
    expect(cfg.nick).toBe("alice");
    expect(cfg.tls.insecure).toBe(false);
  });

  test("parses scheme, port, explicit transfer port, TLS options, password file", async () => {
    const dir = await makeTemp();
    const pwFile = path.join(dir, "pw.txt");
    await writeFile(pwFile, "file-secret\n");
    const cfg = loadConfig({
      WIRED_SERVER_URL: "wireds://server.example:2222/",
      WIRED_USERNAME: "bob",
      WIRED_PASSWORD_FILE: pwFile,
      WIRED_TRANSFER_PORT: "3001",
      WIRED_LOCAL_ROOT: path.join(dir, "local2"),
      WIRED_TLS_FINGERPRINT: "sha256:" + "ab".repeat(32),
      WIRED_TLS_INSECURE: "1",
      WIRED_HEARTBEAT_MS: "0",
      WIRED_KEEP_ACTIVE_MS: "15000",
      WIRED_EVENT_BUFFER: "64",
      WIRED_NICK: "Bob",
      WIRED_STATUS: "testing",
    });
    expect(cfg.host).toBe("server.example");
    expect(cfg.port).toBe(2222);
    expect(cfg.transferPort).toBe(3001);
    expect(cfg.password).toBe("file-secret");
    expect(cfg.tls.fingerprintSha256).toBe("ab".repeat(32));
    expect(cfg.tls.insecure).toBe(true);
    expect(cfg.heartbeatMs).toBe(0);
    expect(cfg.keepActiveMs).toBe(15000);
    expect(cfg.eventBuffer).toBe(64);
    expect(cfg.nick).toBe("Bob");
    expect(cfg.status).toBe("testing");
  });

  test("rejects missing/invalid server URLs, unsupported schemes and bad numbers", () => {
    expect(() => loadConfig({})).toThrow(WiredError);
    expect(() => loadConfig({ WIRED_SERVER_URL: "http://host:2000" })).toThrow(/Unsupported/);
    expect(() => loadConfig({ WIRED_SERVER_URL: "wired://host:2000/path" })).toThrow(/must not contain a path/);
    expect(() => loadConfig({ WIRED_SERVER_URL: "host", WIRED_TRANSFER_PORT: "99999" })).toThrow(/WIRED_TRANSFER_PORT/);
    expect(() => loadConfig({ WIRED_SERVER_URL: "host", WIRED_PASSWORD_FILE: "/does/not/exist" })).toThrow(/WIRED_PASSWORD_FILE/);
  });

  test("WIRED_ENV_FILE overrides Bun-autoloaded .env while explicit env overrides win", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wired-env-select-"));
    try {
      const localRoot = path.join(dir, "local");
      await writeFile(
        path.join(dir, ".env"),
        [
          "WIRED_SERVER_URL=prod.example",
          "WIRED_USERNAME=prod-user",
          "WIRED_PASSWORD=prod-pass",
          "WIRED_TLS_FINGERPRINT=" + "aa".repeat(32),
        ].join("\n"),
      );
      await writeFile(
        path.join(dir, ".env2"),
        [
          "WIRED_SERVER_URL=localhost",
          "WIRED_USERNAME=local-user",
          "WIRED_PASSWORD=local-pass",
          "WIRED_TLS_FINGERPRINT=" + "bb".repeat(32),
        ].join("\n"),
      );
      const configPath = fileURLToPath(new URL("../src/config.ts", import.meta.url));
      const script = `import { loadConfig } from ${JSON.stringify(configPath)}; const c = loadConfig(process.env, { loadDotEnv: true }); console.log(JSON.stringify({ host: c.host, username: c.username, password: c.password, pin: c.tls.fingerprintSha256, localRoot: c.localRoot }));`;
      const childEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !key.startsWith("WIRED_")) childEnv[key] = value;
      }
      const result = spawnSync("bun", ["-e", script], {
        cwd: dir,
        env: {
          ...childEnv,
          WIRED_ENV_FILE: ".env2",
          WIRED_SERVER_URL: "127.0.0.1",
          WIRED_LOCAL_ROOT: localRoot,
        },
        encoding: "utf8",
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output).toEqual({
        host: "127.0.0.1",
        username: "local-user",
        password: "local-pass",
        pin: "bb".repeat(32),
        localRoot,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("WIRED_ENV_FILE ignores cwd .env values absent from the selected file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wired-env-selected-"));
    try {
      const localRoot = path.join(dir, "local");
      await writeFile(
        path.join(dir, ".env"),
        [
          "WIRED_SERVER_URL=fallback.example",
          "WIRED_USERNAME=fallback-user",
          "WIRED_PASSWORD=fallback-pass",
          "WIRED_TLS_INSECURE=1",
          `WIRED_LOCAL_ROOT=${path.join(dir, "leaked-root")}`,
        ].join("\n"),
      );
      await writeFile(
        path.join(dir, "selected.env"),
        [
          "WIRED_SERVER_URL=selected.example",
          "WIRED_USERNAME=selected-user",
          "WIRED_PASSWORD=selected-pass",
        ].join("\n"),
      );
      const configPath = fileURLToPath(new URL("../src/config.ts", import.meta.url));
      const script = `import { loadConfig } from ${JSON.stringify(configPath)}; const c = loadConfig(process.env, { loadDotEnv: true }); console.log(JSON.stringify({ host: c.host, username: c.username, password: c.password, insecure: c.tls.insecure, localRoot: c.localRoot }));`;
      const childEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !key.startsWith("WIRED_")) childEnv[key] = value;
      }
      const result = spawnSync("bun", ["--no-env-file", "-e", script], {
        cwd: dir,
        env: {
          ...childEnv,
          WIRED_ENV_FILE: "selected.env",
          WIRED_LOCAL_ROOT: localRoot,
        },
        encoding: "utf8",
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({
        host: "selected.example",
        username: "selected-user",
        password: "selected-pass",
        insecure: false,
        localRoot,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects a missing explicit WIRED_ENV_FILE", () => {
    expect(() =>
      loadConfig(
        { WIRED_SERVER_URL: "localhost", WIRED_ENV_FILE: "/does/not/exist.env" },
        { loadDotEnv: true },
      ),
    ).toThrow(/WIRED_ENV_FILE/);
  });
});
