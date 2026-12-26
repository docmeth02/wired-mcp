import { describe, expect, test } from "bun:test";
import { WiredError } from "../src/errors.ts";

describe("WiredError.fromServer", () => {
  test("avoids repeating a server message identical to the known error label", () => {
    expect(WiredError.fromServer(511, ["Banned"]).message).toBe("511 Banned");
    expect(WiredError.fromServer(516, ["Permission Denied"]).message).toBe("516 Permission Denied");
    expect(WiredError.fromServer(511, ["Banned"]).serverMessage).toBe("Banned");
  });

  test("keeps custom server text and handles missing text", () => {
    expect(WiredError.fromServer(510, ["Wrong password"]).message).toBe("510 Login Failed: Wrong password");
    expect(WiredError.fromServer(516, []).message).toBe("516 Permission Denied");
    expect(WiredError.fromServer(999, ["custom failure"]).message).toBe("999 Unknown Server Error: custom failure");
  });
});
