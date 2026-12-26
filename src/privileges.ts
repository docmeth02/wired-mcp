import { NUMBER_PRIVILEGES, PRIVILEGE_NAMES, type PrivilegeName } from "./constants.ts";
import { WiredError } from "./errors.ts";

export type Privileges = Record<PrivilegeName, boolean | number>;

export function emptyPrivileges(): Privileges {
  const result = {} as Record<PrivilegeName, boolean | number>;
  for (const name of PRIVILEGE_NAMES) {
    result[name] = NUMBER_PRIVILEGES[name] === true ? 0 : false;
  }
  return result;
}

/** Parse the 23-field privilege specification starting at fields[offset]. */
export function parsePrivileges(fields: string[], offset = 0): Privileges {
  const privileges = emptyPrivileges();
  for (let i = 0; i < PRIVILEGE_NAMES.length; i++) {
    const name = PRIVILEGE_NAMES[i];
    const raw = fields[offset + i];
    if (raw === undefined) continue;
    if (NUMBER_PRIVILEGES[name] === true) {
      const n = Number(raw);
      privileges[name] = Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
    } else {
      privileges[name] = raw === "1";
    }
  }
  return privileges;
}

/** Encode all 23 privilege fields in protocol order. */
export function encodePrivileges(privileges: Privileges): string[] {
  return PRIVILEGE_NAMES.map((name) => {
    const value = privileges[name];
    if (NUMBER_PRIVILEGES[name] === true) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new WiredError("INVALID_ARGUMENT", `Privilege ${name} must be a non-negative integer`);
      }
      return String(value);
    }
    if (typeof value !== "boolean") {
      throw new WiredError("INVALID_ARGUMENT", `Privilege ${name} must be a boolean`);
    }
    return value ? "1" : "0";
  });
}

export function mergePrivileges(base: Privileges, patch: Partial<Privileges>): Privileges {
  const result = { ...base };
  for (const [name, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (!(PRIVILEGE_NAMES as readonly string[]).includes(name)) {
      throw new WiredError("INVALID_ARGUMENT", `Unknown privilege: ${name}`);
    }
    const key = name as PrivilegeName;
    if (NUMBER_PRIVILEGES[key] === true) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new WiredError("INVALID_ARGUMENT", `Privilege ${name} must be a non-negative integer`);
      }
      result[key] = value;
    } else {
      if (typeof value !== "boolean") {
        throw new WiredError("INVALID_ARGUMENT", `Privilege ${name} must be a boolean`);
      }
      result[key] = value;
    }
  }
  return result;
}
