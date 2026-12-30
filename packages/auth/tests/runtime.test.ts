import { describe, expect, test } from "bun:test";
import { isRemoteCliSession } from "../src/runtime";

describe("isRemoteCliSession", () => {
  test("is false for a normal local env", () => {
    expect(isRemoteCliSession({})).toBe(false);
  });

  test("detects SSH and mosh markers", () => {
    expect(isRemoteCliSession({ SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22" })).toBe(true);
    expect(isRemoteCliSession({ SSH_CLIENT: "1.2.3.4 1 22" })).toBe(true);
    expect(isRemoteCliSession({ SSH_TTY: "/dev/pts/0" })).toBe(true);
    expect(isRemoteCliSession({ MOSH: "1" })).toBe(true);
  });
});
