export interface WiredLogger {
  debug(message: string, error?: unknown): void;
  warn(message: string, error?: unknown): void;
}

/** Stderr logger that prefixes every line with the application name; debug lines are only written when enabled. */
export function createLogger(appName: string, debug = false): WiredLogger {
  const write = (message: string, error?: unknown): void => {
    const suffix = error instanceof Error ? `: ${error.message}` : error !== undefined ? `: ${String(error)}` : "";
    process.stderr.write(`[${appName}] ${message}${suffix}\n`);
  };
  return {
    debug: (message, error) => {
      if (debug) write(message, error);
    },
    warn: write,
  };
}
