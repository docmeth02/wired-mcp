import { parseAttributes, type ParsedAttributes } from "./attributes.ts";
import { WiredError } from "./errors.ts";

/** Rights implemented by Wired 2.1 (RFC 4, appendix A.5). Later rights are deliberately absent. */
export const RIGHT_NAMES = [
  "invite",
  "approve-accounts",
  "change-password",
  "page-sysop",
  "answer-pages",
  "read-history",
  "read-latest",
  "style-text",
  "manage-boards",
  "moderate",
  "read-boards",
  "start-topics",
  "write-replies",
  "react",
  "edit-profile",
  "read-connects",
  "send-pictures",
  "hide-activity",
  "change-settings",
  "read-events",
] as const;

export type RightName = (typeof RIGHT_NAMES)[number];

/** A value of `null` means "derive again"; missing means unchanged. */
export type RightSetting = boolean | null;
export type RightChanges = Partial<Record<string, RightSetting>>;

export interface AccountRights {
  /** Explicit settings told by the server; absent means derived. */
  settings: Partial<Record<RightName, RightSetting>>;
  /** Effective rights result for this account/group/session. */
  effective: RightName[];
  /** Raw values/right names for forward compatibility with unknown rights. */
  raw?: { rights?: string; effective?: string };
}

export interface RightsState {
  effective: RightName[];
  settings: Partial<Record<RightName, RightSetting>>;
}

const RIGHT_NAME_PATTERN = /^[a-z0-9-]+$/;

export function isKnownRight(value: string): value is RightName {
  return (RIGHT_NAMES as readonly string[]).includes(value);
}

export function parseRightsAttribute(raw: string | undefined): Partial<Record<RightName, RightSetting>> {
  const settings: Partial<Record<RightName, RightSetting>> = {};
  if (!raw) return settings;
  for (const item of raw.split(" ")) {
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    const name = item.slice(0, eq);
    if (!isKnownRight(name) || settings[name] !== undefined) continue;
    const value = item.slice(eq + 1);
    if (value === "1") settings[name] = true;
    else if (value === "0") settings[name] = false;
    else if (value === "") settings[name] = null;
  }
  return settings;
}

export function parseEffectiveRights(raw: string | undefined): RightName[] {
  if (!raw) return [];
  const result: RightName[] = [];
  for (const name of raw.split(" ")) {
    if (isKnownRight(name) && !result.includes(name)) result.push(name);
  }
  return result;
}

export function parseRightsFromAttributes(attributes: ParsedAttributes): AccountRights {
  const rights = parseRightsAttribute(attributes.values.rights);
  const effective = parseEffectiveRights(attributes.values.effective);
  return {
    settings: rights,
    effective,
    ...(attributes.values.rights !== undefined || attributes.values.effective !== undefined
      ? {
          raw: {
            ...(attributes.values.rights !== undefined ? { rights: attributes.values.rights } : {}),
            ...(attributes.values.effective !== undefined ? { effective: attributes.values.effective } : {}),
          },
        }
      : {}),
  };
}

export function emptyAccountRights(): AccountRights {
  return { settings: {}, effective: [] };
}

/** Encode a rights change into the `rights` attribute value; undefined means send no attribute. */
export function encodeRightsChanges(changes: RightChanges | undefined): string | undefined {
  if (changes === undefined) return undefined;
  const parts: string[] = [];
  for (const [name, setting] of Object.entries(changes)) {
    if (setting === undefined) continue;
    if (!RIGHT_NAME_PATTERN.test(name)) {
      throw new WiredError("INVALID_ARGUMENT", `Invalid right name: ${name}`);
    }
    if (setting !== null && typeof setting !== "boolean") {
      throw new WiredError("INVALID_ARGUMENT", `Right ${name} must be true, false or null`);
    }
    parts.push(`${name}=${setting === null ? "" : setting ? "1" : "0"}`);
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

/** Parse a `rights=...` attribute from a command/message field. */
export function rightsFromFields(fields: string[], from: number): AccountRights {
  return parseRightsFromAttributes(parseAttributes(fields, from));
}

export function rightsStateFromAttributes(attributes: ParsedAttributes): RightsState {
  return {
    effective: parseEffectiveRights(attributes.values.effective),
    settings: parseRightsAttribute(attributes.values.rights),
  };
}
