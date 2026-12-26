const PREFIX = "[wired-mcp]";

export function logDebug(enabled: boolean, message: string, error?: unknown): void {
  if (!enabled) return;
  const suffix = error instanceof Error ? `: ${error.message}` : error !== undefined ? `: ${String(error)}` : "";
  process.stderr.write(`${PREFIX} ${message}${suffix}\n`);
}

export function logWarn(message: string, error?: unknown): void {
  const suffix = error instanceof Error ? `: ${error.message}` : error !== undefined ? `: ${String(error)}` : "";
  process.stderr.write(`${PREFIX} ${message}${suffix}\n`);
}
