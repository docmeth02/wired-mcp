import { describe, expect, test } from "bun:test";
import { buildInviteLink, isReachableInviteHost, parseInviteLink, sanitizeInviteCode } from "../src/invite.ts";
import { guessMimeType } from "../src/checksum.ts";
import { neutralPictureName } from "../src/pictures.ts";

describe("invitation links", () => {
  test("parses host, default port and code", () => {
    expect(parseInviteLink("wired://harbor.example.com/?invite=K7QF2MZX4RTB3WNA")).toEqual({
      host: "harbor.example.com",
      port: 2000,
      code: "K7QF2MZX4RTB3WNA",
    });
  });

  test("parses explicit ports and bracketed IPv6", () => {
    expect(parseInviteLink("wired://[2001:db8::1]:2010/?invite=ABC")).toEqual({
      host: "2001:db8::1",
      port: 2010,
      code: "ABC",
    });
  });

  test("uses the first invite and ignores other query items and userinfo", () => {
    expect(parseInviteLink("wired://login:password@host:2001/?other=1&invite=FIRST&invite=SECOND")).toEqual({
      host: "host",
      port: 2001,
      code: "FIRST",
    });
  });

  test("sanitizes stranger-provided codes", () => {
    expect(sanitizeInviteCode("A\u0000B\nC\u007fD")).toBe("ABCD");
    expect(sanitizeInviteCode("A".repeat(45))).toBe("A".repeat(40));
  });

  test("rejects invalid links", () => {
    expect(parseInviteLink("https://host/?invite=CODE")).toBeUndefined();
    expect(parseInviteLink("wired://host/?other=CODE")).toBeUndefined();
    expect(parseInviteLink("wired:///?invite=CODE")).toBeUndefined();
    expect(parseInviteLink("wired://host/?invite=")).toBeUndefined();
  });

  test("builds public links and omits local/private hosts", () => {
    expect(buildInviteLink("harbor.example.com", 2000, "CODE")).toEqual({
      link: "wired://harbor.example.com/?invite=CODE",
    });
    expect(buildInviteLink("harbor.example.com", 2010, "CODE")).toEqual({
      link: "wired://harbor.example.com:2010/?invite=CODE",
    });
    expect(buildInviteLink("2001:db8::1", 2010, "CODE")).toEqual({
      link: "wired://[2001:db8::1]:2010/?invite=CODE",
    });
    for (const host of ["127.0.0.1", "192.168.1.5", "10.0.0.2", "localhost", "name.local", "::1", "fe80::1"]) {
      expect(isReachableInviteHost(host)).toBe(false);
      const built = buildInviteLink(host, 2000, "CODE");
      expect(built.link).toBeUndefined();
      expect(typeof built.omitted_reason).toBe("string");
    }
  });
});

describe("neutral picture names", () => {
  test("uses detected content extension", () => {
    expect(neutralPictureName(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe("Picture.png");
    expect(neutralPictureName(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("Picture.jpg");
    expect(neutralPictureName(Buffer.from("GIF89a", "ascii"))).toBe("Picture.gif");
    const webp = Buffer.concat([Buffer.from("RIFF\x00\x00\x00\x00WEBP", "binary")]);
    expect(neutralPictureName(webp)).toBe("Picture.webp");
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic00000000", "ascii")]);
    expect(guessMimeType(heic)).toBe("image/heic");
    expect(neutralPictureName(heic)).toBe("Picture.heic");
    expect(neutralPictureName(Buffer.from("not an image", "utf8"))).toBe("Picture.png");
  });
});
