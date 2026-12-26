import { describe, expect, test } from "bun:test";
import { FrameDecoder, encodeCommand, parseWireMessage } from "../src/encoding.ts";
import { EOT_CHAR, FS_CHAR, MAX_OUTBOUND_FRAME } from "../src/constants.ts";
import { WiredError } from "../src/errors.ts";

describe("encodeCommand", () => {
  test("encodes commands without arguments", () => {
    expect(encodeCommand("PING").toString("utf8")).toBe(`PING${EOT_CHAR}`);
    expect(encodeCommand("CLEARNEWS").toString("utf8")).toBe(`CLEARNEWS${EOT_CHAR}`);
  });

  test("joins fields with FS and preserves spaces/newlines/empty strings", () => {
    expect(encodeCommand("SAY", ["1", "hello world\nsecond line"]).toString("utf8")).toBe(
      `SAY 1${FS_CHAR}hello world\nsecond line${EOT_CHAR}`,
    );
    expect(encodeCommand("PASS", [""]).toString("utf8")).toBe(`PASS ${EOT_CHAR}`);
    expect(encodeCommand("COMMENT", ["/file name", ""]).toString("utf8")).toBe(
      `COMMENT /file name${FS_CHAR}${EOT_CHAR}`,
    );
  });

  test("rejects unsafe control characters in arguments", () => {
    for (const bad of ["a\x04b", "a\x1cb", "a\x00b"]) {
      expect(() => encodeCommand("SAY", ["1", bad])).toThrow(WiredError);
    }
  });

  test("rejects invalid command names and oversized frames", () => {
    expect(() => encodeCommand("say")).toThrow(WiredError);
    expect(() => encodeCommand("SAY 1")).toThrow(WiredError);
    expect(() => encodeCommand("A".repeat(MAX_OUTBOUND_FRAME + 10))).toThrow(/FRAME_TOO_LARGE|server limit/);
  });
});

describe("FrameDecoder", () => {
  test("splits frames across chunks and preserves empty frames", () => {
    const decoder = new FrameDecoder(1024);
    const a = Buffer.from(`300 1${FS_CHAR}2${FS_CHAR}hello${EOT_CHAR}`);
    const b = Buffer.from(`202 Pong${EOT_CHAR}${EOT_CHAR}`);
    const combined = Buffer.concat([a, b]);
    expect(decoder.push(combined.subarray(0, 3))).toEqual([]);
    const rest = decoder.push(combined.subarray(3));
    expect(rest.map((f) => f.toString("utf8"))).toEqual([
      `300 1${FS_CHAR}2${FS_CHAR}hello`,
      "202 Pong",
      "",
    ]);
  });

  test("throws on oversized incomplete or complete frames and can reset", () => {
    const decoder = new FrameDecoder(10);
    expect(() => decoder.push(Buffer.from("12345678901"))).toThrow(WiredError);
    decoder.reset();
    expect(decoder.push(Buffer.from("1234567890\x04")).map((f) => f.toString())).toEqual(["1234567890"]);
  });
});

describe("parseWireMessage", () => {
  test("parses identifier and FS fields including empty fields", () => {
    expect(parseWireMessage(Buffer.from(`302 1${FS_CHAR}2${FS_CHAR}${FS_CHAR}3`))).toEqual({
      id: 302,
      args: ["1", "2", "", "3"],
      raw: `302 1${FS_CHAR}2${FS_CHAR}${FS_CHAR}3`,
    });
    expect(parseWireMessage(Buffer.from(`300 1${FS_CHAR}2${FS_CHAR}`))?.args).toEqual(["1", "2", ""]);
    expect(parseWireMessage(Buffer.from("500"))).toEqual({ id: 500, args: [], raw: "500" });
    expect(parseWireMessage(Buffer.from("202 Pong"))?.args).toEqual(["Pong"]);
  });

  test("rejects non-message frames", () => {
    expect(parseWireMessage(Buffer.from("HELLO"))).toBeNull();
    expect(parseWireMessage(Buffer.from(""))).toBeNull();
    expect(parseWireMessage(Buffer.from("20 Pong"))).toBeNull();
    expect(parseWireMessage(Buffer.from("2000 x"))).toBeNull();
  });
});
