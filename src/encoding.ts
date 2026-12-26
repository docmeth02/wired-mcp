import { release as osRelease } from "node:os";
import {
  APP_NAME,
  APP_VERSION,
  EOT,
  FS_CHAR,
  MAX_INBOUND_FRAME,
  MAX_OUTBOUND_FRAME,
} from "./constants.ts";
import { WiredError } from "./errors.ts";

export interface WireMessage {
  id: number;
  args: string[];
  raw: string;
}

export function assertSafeField(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new WiredError("INVALID_ARGUMENT", `${what} must be a string`);
  }
  if (value.includes("\0")) {
    throw new WiredError("INVALID_ARGUMENT", `${what} must not contain NUL`);
  }
  if (value.includes("\x04")) {
    throw new WiredError("INVALID_ARGUMENT", `${what} must not contain EOT`);
  }
  if (value.includes("\x1c")) {
    throw new WiredError("INVALID_ARGUMENT", `${what} must not contain FS`);
  }
  return value;
}

export function encodeCommand(name: string, args: string[] = []): Buffer {
  if (!/^[A-Z]+$/.test(name)) {
    throw new WiredError("INVALID_ARGUMENT", `Invalid command name: ${name}`);
  }
  let text = name;
  if (args.length > 0) {
    const fields = args.map((arg, index) => assertSafeField(arg, `${name} argument ${index + 1}`));
    text += " " + fields.join(FS_CHAR);
  }
  text += String.fromCharCode(EOT);
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length > MAX_OUTBOUND_FRAME) {
    throw new WiredError(
      "FRAME_TOO_LARGE",
      `Encoded ${name} frame is ${buffer.length} bytes; server limit is ${MAX_OUTBOUND_FRAME}`,
    );
  }
  return buffer;
}

export function parseWireMessage(frame: Buffer): WireMessage | null {
  const raw = frame.toString("utf8");
  if (raw.length === 0) return null;
  const space = raw.indexOf(" ");
  const idText = space === -1 ? raw : raw.slice(0, space);
  if (!/^\d{3}$/.test(idText)) return null;
  const id = Number(idText);
  if (space === -1) {
    return { id, args: [], raw };
  }
  const rest = raw.slice(space + 1);
  return { id, args: rest === "" ? [""] : rest.split(FS_CHAR), raw };
}

export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxFrame: number;

  constructor(maxFrame = MAX_INBOUND_FRAME) {
    this.maxFrame = maxFrame;
  }

  push(chunk: Buffer): Buffer[] {
    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames: Buffer[] = [];
    let start = 0;
    for (;;) {
      const end = this.buffer.indexOf(EOT, start);
      if (end === -1) break;
      const frame = this.buffer.subarray(start, end);
      if (frame.length > this.maxFrame) {
        throw new WiredError("FRAME_TOO_LARGE", `Incoming frame exceeds ${this.maxFrame} bytes`);
      }
      frames.push(frame);
      start = end + 1;
    }
    if (start > 0) {
      this.buffer = this.buffer.subarray(start);
    }
    if (this.buffer.length > this.maxFrame) {
      throw new WiredError("FRAME_TOO_LARGE", `Incoming frame exceeds ${this.maxFrame} bytes`);
    }
    return frames;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

export function numField(value: string | undefined, fallback = 0): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function optionalNum(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export function boolField(value: string | undefined): boolean {
  return value === "1";
}

export function optionalString(value: string | undefined): string | undefined {
  return value === undefined ? undefined : value;
}

export function clientVersionString(): string {
  const osName = process.platform === "darwin" ? "Darwin" : process.platform;
  const osVersion = osRelease();
  const arch = process.arch;
  const clean = (s: string) => s.replace(/[();\s]+/g, "_");
  return `${APP_NAME}/${APP_VERSION} (${clean(osName)}; ${clean(String(osVersion))}; ${clean(arch)})`;
}
