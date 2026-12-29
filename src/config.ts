import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadClientConfig, parseBool, type WiredClientConfig } from "@wired/client";

export interface WiredConfig extends WiredClientConfig {
  localRoot: string;
  permissions: {
    write: boolean;
    delete: boolean;
    rights: boolean;
  };
}

const appRoot = fileURLToPath(new URL("..", import.meta.url));

export function loadConfig(env: NodeJS.ProcessEnv = process.env, options?: { loadDotEnv?: boolean }): WiredConfig {
  const config = loadClientConfig(env, {
    loadDotEnv: options?.loadDotEnv,
    defaultEnvFiles: [path.resolve(process.cwd(), ".env"), path.join(appRoot, ".env")],
    envFileFallbackDir: appRoot,
  });

  const localRoot = path.resolve(
    (env.WIRED_LOCAL_ROOT ?? "").trim() || path.join(homedir(), ".wired-mcp"),
  );
  mkdirSync(localRoot, { recursive: true });

  return {
    ...config,
    localRoot,
    permissions: {
      write: parseBool(env.WIRED_ALLOW_WRITE),
      delete: parseBool(env.WIRED_ALLOW_DELETE),
      rights: parseBool(env.WIRED_ALLOW_RIGHTS),
    },
  };
}
