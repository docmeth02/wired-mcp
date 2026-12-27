import type { ParsedAttributes } from "./attributes.ts";
import { ERROR_NAMES } from "./constants.ts";

export class WiredError extends Error {
  readonly code: string | number;
  readonly serverCode?: number;
  readonly serverMessage?: string;
  readonly details?: unknown;

  constructor(
    code: string | number,
    message: string,
    options?: { serverCode?: number; serverMessage?: string; details?: unknown; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "WiredError";
    this.code = code;
    this.serverCode = options?.serverCode;
    this.serverMessage = options?.serverMessage;
    this.details = options?.details;
  }

  static fromServer(code: number, args: string[]): WiredError {
    const known = ERROR_NAMES[code];
    const serverMessage = args.join(" ").trim();
    const label = known ?? "Unknown Server Error";
    const duplicate = known !== undefined && serverMessage.toLowerCase() === known.toLowerCase();
    const message = !serverMessage || duplicate ? `${code} ${label}` : `${code} ${label}: ${serverMessage}`;
    return new WiredError(code, message, {
      serverCode: code,
      serverMessage: serverMessage || known,
    });
  }

  /** A tagged command result code (211 code attribute), carrying retry seconds when present. */
  static fromResult(code: number, attributes?: ParsedAttributes): WiredError {
    const known = ERROR_NAMES[code];
    const label = known ?? "Unknown Server Error";
    const rawRetry = attributes?.values.retry;
    const retry = rawRetry !== undefined && /^\d+$/.test(rawRetry) ? Number(rawRetry) : undefined;
    const message = retry !== undefined ? `${code} ${label} (retry after ${retry}s)` : `${code} ${label}`;
    return new WiredError(code, message, {
      serverCode: code,
      serverMessage: label,
      details: retry !== undefined ? { retry } : attributes && attributes.entries.length > 0 ? attributes.values : undefined,
    });
  }
}

export function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function serializeError(error: unknown): {
  code: string | number;
  message: string;
  server_code?: number;
  server_message?: string;
  details?: unknown;
} {
  if (error instanceof WiredError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.serverCode !== undefined ? { server_code: error.serverCode } : {}),
      ...(error.serverMessage !== undefined ? { server_message: error.serverMessage } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    };
  }
  if (error instanceof Error) {
    return { code: "INTERNAL_ERROR", message: error.message };
  }
  return { code: "INTERNAL_ERROR", message: String(error) };
}

/** Shape returned to MCP callers when a mutating command was sent but its outcome is unknown. */
export function outcomeUnknownPayload(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof WiredError) || error.code !== "OUTCOME_UNKNOWN") return undefined;
  const details = error.details && typeof error.details === "object" ? (error.details as Record<string, unknown>) : {};
  return {
    outcome: "unknown",
    may_have_applied: true,
    retry_safe: false,
    ...details,
    message: error.message,
  };
}
