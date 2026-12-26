import { describe, expect, test } from "bun:test";
import { PRIVILEGE_NAMES } from "../src/constants.ts";
import { passwordToken, sha1Hex } from "../src/checksum.ts";
import { encodePrivileges, emptyPrivileges, mergePrivileges, parsePrivileges } from "../src/privileges.ts";

describe("privileges", () => {
  test("has the 23 RFC 2.9 fields in order", () => {
    expect(PRIVILEGE_NAMES.length).toBe(23);
    expect(PRIVILEGE_NAMES[0]).toBe("get-user-info");
    expect(PRIVILEGE_NAMES[18]).toBe("download-speed");
    expect(PRIVILEGE_NAMES[22]).toBe("change-topic");
    expect(emptyPrivileges()["download-speed"]).toBe(0);
    expect(emptyPrivileges().download).toBe(false);
  });

  test("parses and encodes round-trip with booleans and numbers", () => {
    const fields = [
      "1", "0", "1", "0", "1", "1", "0", "1", "0", "1", "0", "1", "0", "1", "0", "1", "1", "0",
      "12345", "0", "42", "999", "1",
    ];
    const privileges = parsePrivileges(fields);
    expect(privileges["get-user-info"]).toBe(true);
    expect(privileges.broadcast).toBe(false);
    expect(privileges["upload-anywhere"]).toBe(false);
    expect(privileges["download-speed"]).toBe(12345);
    expect(privileges["upload-speed"]).toBe(0);
    expect(privileges["download-limit"]).toBe(42);
    expect(privileges["upload-limit"]).toBe(999);
    expect(privileges["change-topic"]).toBe(true);
    expect(encodePrivileges(privileges)).toEqual(fields);
  });

  test("supports offsets (600/601 reply layout) and missing fields default safely", () => {
    const withPrefix = ["user", "********", "group", ...encodePrivileges(mergePrivileges(emptyPrivileges(), { upload: true }))];
    expect(parsePrivileges(withPrefix, 3).upload).toBe(true);
    expect(parsePrivileges(["just", "two"]).download).toBe(false);
  });

  test("merge keeps unspecified privileges and validates types", () => {
    const base = mergePrivileges(emptyPrivileges(), { download: true, "upload-limit": 10 });
    const merged = mergePrivileges(base, { upload: true });
    expect(merged.download).toBe(true);
    expect(merged.upload).toBe(true);
    expect(merged["upload-limit"]).toBe(10);
    expect(() => mergePrivileges(base, { download: 1 as unknown as boolean })).toThrow();
    expect(() => mergePrivileges(base, { "download-speed": -1 })).toThrow();
    expect(() => mergePrivileges(base, { unknown: true } as never)).toThrow();
  });
});

describe("password tokens", () => {
  test("empty password produces empty token; otherwise lowercase SHA-1 hex", () => {
    expect(passwordToken("")).toBe("");
    expect(passwordToken("password")).toBe("5baa61e4c9b93f3f0682250b6cf8331b7ee68fd8");
    expect(passwordToken("pässword")).toBe(sha1Hex(Buffer.from("pässword", "utf8")));
    expect(passwordToken("password")).toMatch(/^[0-9a-f]{40}$/);
  });
});
