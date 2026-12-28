import { describe, expect, test } from "bun:test";
import {
  parseAgreement,
  parseApplication,
  parseConnect,
  parseNewFile,
  parsePictureReady,
  parsePictureReceived,
  parsePicturesAttribute,
  parseProfile,
  parseReactionSummary,
} from "../src/protocol.ts";
import { parseEffectiveRights, parseRightsAttribute } from "../src/rights.ts";

describe("Build 6/7 protocol parsers", () => {
  test("parses pictures separated by GS and RS", () => {
    const raw = "31\x1ejpeg\x1e482113\x1eSunset.jpg\x1e/Attachments/X\x1e1600\x1e1200\x1d32\x1epng\x1e12\x1eA.png\x1e\x1e1\x1e1";
    const pictures = parsePicturesAttribute(raw);
    expect(pictures).toHaveLength(2);
    expect(pictures[0]).toEqual({
      id: "31",
      type: "jpeg",
      size: 482113,
      name: "Sunset.jpg",
      path: "/Attachments/X",
      width: 1600,
      height: 1200,
    });
    expect(pictures[1]).toEqual({ id: "32", type: "png", size: 12, name: "A.png", path: "", width: 1, height: 1 });
  });

  test("parses reaction summaries", () => {
    expect(parseReactionSummary("\u{1F44D}:3:1 \u2764\uFE0F:1")).toEqual([
      { emoji: "\u{1F44D}", count: 3, own: true },
      { emoji: "\u2764\uFE0F", count: 1 },
    ]);
    expect(parseReactionSummary("bad:0 :x:2")).toEqual([]);
  });

  test("parses profile links, style, image and hidden", () => {
    const profile = parseProfile([
      "bob",
      "text=Hello world",
      "style=bold:0,5",
      "image=AAAA",
      "links=Home\x1ehttps://example.org:8443/x\x1dWired\x1ewired://server:2000/y",
      "since=2026-12-20T18:00:00+01:00",
      "seen=2026-12-27T20:15:00+01:00",
      "hidden=1",
    ]);
    expect(profile?.login).toBe("bob");
    expect(profile?.text).toBe("Hello world");
    expect(profile?.style_ranges).toEqual([{ kind: "bold", start: 0, length: 5 }]);
    expect(profile?.links).toEqual([
      { name: "Home", address: "https://example.org:8443/x" },
      { name: "Wired", address: "wired://server:2000/y" },
    ]);
    expect(profile?.image_base64).toBe("AAAA");
    expect(profile?.image_bytes).toBe(3);
    expect(profile?.hidden).toBe(true);
    expect(profile?.seen).toBe("2026-12-27T20:15:00+01:00");
  });

  test("parses connects, applications and new files", () => {
    expect(parseConnect(["2026-12-27T20:59:12+01:00", "Bob", "bob", "member=1"])).toEqual({
      time: "2026-12-27T20:59:12+01:00",
      nick: "Bob",
      login: "bob",
      member: true,
    });
    expect(parseApplication(["carol", "2026-12-27T21:05:00+01:00", "I know Bob", "ip=192.0.2.7"])).toEqual({
      login: "carol",
      date: "2026-12-27T21:05:00+01:00",
      text: "I know Bob",
      ip: "192.0.2.7",
    });
    expect(
      parseNewFile([
        "/Music/Harbor.flac",
        "0",
        "31457280",
        "2026-12-27T18:00:00+01:00",
        "2026-12-27T18:00:00+01:00",
        "id=812",
        "found=2026-12-27T18:00:03+01:00",
      ]),
    ).toEqual({
      path: "/Music/Harbor.flac",
      type: 0,
      typeName: "",
      size: 31457280,
      created: "2026-12-27T18:00:00+01:00",
      modified: "2026-12-27T18:00:00+01:00",
      id: "812",
      found: "2026-12-27T18:00:03+01:00",
    });
  });

  test("parses picture ready and received messages", () => {
    expect(parsePictureReady(["31", "abc", "type=jpeg", "size=482113", "name=Sunset.jpg", "width=1600", "height=1200"])).toEqual({
      picture: "31",
      hash: "abc",
      type: "jpeg",
      size: 482113,
      name: "Sunset.jpg",
      width: 1600,
      height: 1200,
    });
    expect(parsePictureReceived(["31", "0", "type=jpeg", "width=1600", "height=1200"])).toEqual({
      picture: "31",
      code: 0,
      type: "jpeg",
      width: 1600,
      height: 1200,
    });
  });

  test("negotiates Build 6 capabilities and parameters", () => {
    const agreement = parseAgreement([
      "x1 draft=1 transfers=1 entries=1 style=1 change=2 rights=1 account=2 page=1 boards=1 profile=1 files=1 pictures=1",
      "protocol=1.2 command=262144 text=65536 lines=100 pictures=4 picture-size=10000000 reactions=12 image-size=49152",
    ]);
    expect(agreement.capabilities).toEqual({
      entries: 1,
      style: 1,
      change: 2,
      rights: 1,
      account: 2,
      page: 1,
      boards: 1,
      profile: 1,
      files: 1,
      pictures: 1,
      transfers: 1,
    });
    expect(agreement.parameters.lines).toBe(100);
    expect(agreement.parameters.pictures).toBe(4);
    expect(agreement.parameters["picture-size"]).toBe(10000000);
    expect(agreement.parameters.reactions).toBe(12);
    expect(agreement.parameters["image-size"]).toBe(49152);
  });

  test("recognises Build 6/7 rights", () => {
    expect(parseRightsAttribute("hide-activity=1 react=0 edit-profile=")).toEqual({
      "hide-activity": true,
      react: false,
      "edit-profile": null,
    });
    expect(parseEffectiveRights("react edit-profile read-connects send-pictures hide-activity")).toEqual([
      "react",
      "edit-profile",
      "read-connects",
      "send-pictures",
      "hide-activity",
    ]);
  });
});
