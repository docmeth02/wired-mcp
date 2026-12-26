import { describe, expect, test } from "bun:test";
import { normalizeRemotePath, remoteBasename } from "../src/remote-path.ts";
import { WiredError } from "../src/errors.ts";

describe("remote paths", () => {
  test("normalizes to absolute POSIX paths", () => {
    expect(normalizeRemotePath("/")).toBe("/");
    expect(normalizeRemotePath("pub/file.txt")).toBe("/pub/file.txt");
    expect(normalizeRemotePath("/pub//sub/")).toBe("/pub/sub");
    expect(normalizeRemotePath("/a/b/../c/")).toBe("/a/c");
    expect(normalizeRemotePath("/..")).toBe("/");
  });

  test("preserves leading and trailing spaces in names", () => {
    expect(normalizeRemotePath("/Drafts ")).toBe("/Drafts ");
    expect(normalizeRemotePath("/Drafts")).toBe("/Drafts");
    expect(normalizeRemotePath("/ Drafts")).toBe("/ Drafts");
    expect(normalizeRemotePath(" Drafts ")).toBe("/ Drafts ");
    expect(remoteBasename("/Drafts ")).toBe("Drafts ");
  });

  test("rejects empty paths and control separators", () => {
    for (const bad of ["", "   ", "/a\x04b", "/a\x1cb", "/a\x00b"]) {
      expect(() => normalizeRemotePath(bad)).toThrow(WiredError);
    }
  });

  test("basename requires a filename", () => {
    expect(remoteBasename("/pub/file.txt")).toBe("file.txt");
    expect(remoteBasename("name")).toBe("name");
    expect(() => remoteBasename("/")).toThrow(WiredError);
    expect(() => remoteBasename("/pub/..")).toThrow(WiredError);
  });
});
