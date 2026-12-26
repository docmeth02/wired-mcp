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
