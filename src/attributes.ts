import { WiredError } from "./errors.ts";
import { boolField, numField } from "./encoding.ts";

export interface ParsedAttributes {
  /** First value of each valid key=value field. */
  values: Record<string, string>;
  /** All valid attribute fields in wire order. */
  entries: Array<[string, string]>;
}

const KEY_PATTERN = /^[a-z0-9-]+$/;
const BOOLEAN_VALUES: Record<string, boolean> = { "0": false, "1": true };

/** Parse attributes from already FS-split fields starting at `from`. Unknown fields are ignored. */
export function parseAttributes(fields: string[], from = 0): ParsedAttributes {
  const values: Record<string, string> = {};
  const entries: Array<[string, string]> = [];
  for (let index = from; index < fields.length; index++) {
    const field = fields[index];
    const eq = field.indexOf("=");
    if (eq <= 0) continue;
    const key = field.slice(0, eq);
    if (!KEY_PATTERN.test(key)) continue;
    const value = field.slice(eq + 1);
    if (values[key] !== undefined) continue;
    values[key] = value;
    entries.push([key, value]);
  }
  return { values, entries };
}

export function attrPair(attributes: ParsedAttributes, key: string): [string, string] | undefined {
  return attributes.entries.find(([name]) => name === key);
}

export function attrString(attributes: ParsedAttributes, key: string): string | undefined {
  return attributes.values[key];
}

export function attrBoolean(attributes: ParsedAttributes, key: string): boolean | undefined {
  const value = attributes.values[key];
  if (value === undefined) return undefined;
  return BOOLEAN_VALUES[value];
}

export function attrNumber(attributes: ParsedAttributes, key: string): number | undefined {
  const value = attributes.values[key];
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** ID64 and other 64-bit numbers are kept as decimal strings to avoid JS integer precision loss. */
export function attrId64(attributes: ParsedAttributes, key: string): string | undefined {
  const value = attributes.values[key];
  if (value === undefined || !/^[1-9]\d{0,18}$/.test(value)) return undefined;
  return value;
}

export function id64Field(value: string | undefined): string | undefined {
  if (value === undefined || !/^[1-9]\d{0,18}$/.test(value)) return undefined;
  return value;
}

export function id64OrZero(value: string | undefined): string | undefined {
  if (value === undefined || !/^(0|[1-9]\d{0,18})$/.test(value)) return undefined;
  return value;
}

/** Validate a key=value attribute that will be sent to the server. */
export function assertAttribute(key: string, value: string): [string, string] {
  if (!KEY_PATTERN.test(key)) throw new WiredError("INVALID_ARGUMENT", `Invalid attribute key: ${key}`);
  if (value.includes("\x04") || value.includes("\x1c") || value.includes("\0")) {
    throw new WiredError("INVALID_ARGUMENT", `Attribute ${key} contains a forbidden separator`);
  }
  return [key, value];
}

export function boolAttr(value: boolean | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value ? "1" : "0";
}

export function attrBoolValue(value: string | undefined): boolean {
  return boolField(value);
}

export function attrNumValue(value: string | undefined, fallback = 0): number {
  return numField(value, fallback);
}
