import { describe, expect, test } from "bun:test";
import { parseStyleRanges } from "../src/style.ts";

describe("parseStyleRanges", () => {
  test("keeps colons in link addresses", () => {
    const address = "https://example.org:8080/a";
    const ranges = parseStyleRanges("word", `link:0,4:${address}`);
    expect(ranges).toEqual([{ kind: "link", start: 0, length: 4, argument: address }]);
  });

  test("keeps colons in wired links and handles colors", () => {
    const wiredAddress = "wired://server:2000/file";
    expect(parseStyleRanges("word", `link:0,4:${wiredAddress}`)).toEqual([
      { kind: "link", start: 0, length: 4, argument: wiredAddress },
    ]);
    expect(parseStyleRanges("word", "color:0,4:red")).toEqual([
      { kind: "color", start: 0, length: 4, argument: "red" },
    ]);
  });

  test("rejects arguments on styles that do not take one", () => {
    expect(parseStyleRanges("word", "bold:0,4:x")).toEqual([]);
    expect(parseStyleRanges("word", "link:0,4:")).toEqual([]);
  });
});
