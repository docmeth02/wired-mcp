import { describe, expect, test } from "bun:test";
import {
  OFFERED_CAPABILITIES,
  parseBan,
  parseMonitorTransfer,
  parseMonitorUser,
  parseServerEvent,
  parseSetting,
} from "../src/protocol.ts";
import { parseEffectiveRights, parseRightsAttribute } from "../src/rights.ts";
import { findDestructiveSettingChanges } from "../src/settings-safety.ts";

describe("Build 9 negotiation and rights", () => {
  test("offers settings, monitor and events capabilities", () => {
    expect(OFFERED_CAPABILITIES.settings).toBe(1);
    expect(OFFERED_CAPABILITIES.monitor).toBe(1);
    expect(OFFERED_CAPABILITIES.events).toBe(1);
  });

  test("parses new rights", () => {
    expect(parseRightsAttribute("change-settings=1 read-events=0")).toEqual({
      "change-settings": true,
      "read-events": false,
    });
    expect(parseEffectiveRights("change-settings read-events")).toEqual(["change-settings", "read-events"]);
  });
});

describe("Build 9 message parsers", () => {
  test("parses settings and changed settings", () => {
    expect(parseSetting(["ban-time", "1800", "default=1800"])).toEqual({
      name: "ban-time",
      value: "1800",
      default: "1800",
    });
    expect(parseSetting(["port", "2000", "default=2000", "fixed=1"])).toEqual({
      name: "port",
      value: "2000",
      default: "2000",
      fixed: true,
    });
    expect(parseSetting(["banner", ""])).toEqual({ name: "banner", value: "" });
  });

  test("parses monitor users and transfers", () => {
    expect(parseMonitorUser(["7", "2026-12-28T20:00:00+01:00", "2026-12-28T20:01:00+01:00", "Wired/2.1"])).toEqual({
      uid: 7,
      login_time: "2026-12-28T20:00:00+01:00",
      active: "2026-12-28T20:01:00+01:00",
      version: "Wired/2.1",
      transfers: [],
    });
    expect(parseMonitorUser(["7", "2026-12-28T20:01:00+01:00", "Wired/2.1"])).toEqual({
      uid: 7,
      login_time: "",
      active: "2026-12-28T20:01:00+01:00",
      version: "Wired/2.1",
      transfers: [],
    });
    expect(parseMonitorTransfer(["7", "1", "/Files/a.bin", "100", "state=running", "transferred=40", "speed=20"])).toEqual({
      uid: 7,
      upload: true,
      path: "/Files/a.bin",
      size: 100,
      state: "running",
      transferred: 40,
      speed: 20,
    });
    expect(parseMonitorTransfer(["7", "0", "/Files/b.bin", "5", "state=queued", "position=2"])).toEqual({
      uid: 7,
      upload: false,
      path: "/Files/b.bin",
      size: 5,
      state: "queued",
      position: 2,
    });
  });

  test("parses bans and event log entries", () => {
    expect(
      parseBan([
        "9",
        "2026-12-28T20:00:00+01:00",
        "2026-12-28T20:30:00+01:00",
        "user=bob",
        "user-nick=Bob",
        "member=1",
        "nick=Alice",
        "login=alice",
        "reason=spam",
        "ip=203.0.113.5",
      ]),
    ).toEqual({
      id: "9",
      time: "2026-12-28T20:00:00+01:00",
      until: "2026-12-28T20:30:00+01:00",
      user: "bob",
      user_nick: "Bob",
      member: true,
      nick: "Alice",
      login: "alice",
      reason: "spam",
      ip: "203.0.113.5",
    });
    expect(
      parseServerEvent([
        "12",
        "2026-12-28T20:00:00+01:00",
        "setting-changed",
        "nick=Alice",
        "login=alice",
        "member=1",
        "setting=ban-time",
        "old=1800",
        "new=3600",
      ]),
    ).toEqual({
      id: "12",
      time: "2026-12-28T20:00:00+01:00",
      event: "setting-changed",
      attributes: { nick: "Alice", login: "alice", member: "1", setting: "ban-time", old: "1800", new: "3600" },
    });
  });
});

describe("destructive setting changes", () => {
  test("detects lowering and attachment removal only", () => {
    const current = {
      "history-time": "604800",
      "history-size": "10000000",
      "connects-time": "unlimited",
      "picture-space": "0",
      "news-limit": "10",
      attachments: "1",
      "ban-time": "1800",
    };
    expect(findDestructiveSettingChanges({ "history-time": "604800" }, current)).toEqual([]);
    expect(findDestructiveSettingChanges({ "history-time": "3600" }, current)).toEqual(["history-time"]);
    expect(findDestructiveSettingChanges({ "history-time": "0" }, current)).toEqual(["history-time"]);
    expect(findDestructiveSettingChanges({ "history-size": "20000000" }, current)).toEqual([]);
    expect(findDestructiveSettingChanges({ "history-size": "2000000" }, current)).toEqual(["history-size"]);
    expect(findDestructiveSettingChanges({ "connects-time": "unlimited" }, current)).toEqual([]);
    expect(findDestructiveSettingChanges({ "connects-time": "24" }, current)).toEqual(["connects-time"]);
    expect(findDestructiveSettingChanges({ "picture-space": "0" }, current)).toEqual([]);
    expect(findDestructiveSettingChanges({ "picture-space": "1000000" }, current)).toEqual(["picture-space"]);
    expect(findDestructiveSettingChanges({ "news-limit": "0" }, current)).toEqual([]);
    expect(findDestructiveSettingChanges({ "news-limit": "5" }, current)).toEqual(["news-limit"]);
    expect(findDestructiveSettingChanges({ attachments: "0" }, current)).toEqual(["attachments"]);
    expect(findDestructiveSettingChanges({ attachments: "1", "ban-time": "3600" }, current)).toEqual([]);
  });
});
