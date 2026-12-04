import { describe, expect, test } from "bun:test";
import { classifyAuthFailure, describeAgentFailure } from "./lib/engine/agent-failure";

const codexLog = [
  "ERROR codex_login::auth::manager: Failed to refresh token: 401 Unauthorized: Your refresh token was already used. Please log out and sign in again.",
  "Reconnecting... 5/5",
  "workspace routing discovery unauthorized (401)",
].join("\n");

const ctx = {
  harness: { name: "codex", displayName: "Codex" },
  alternatives: ["claude-code"],
};

describe("describeAgentFailure", () => {
  test("Codex refresh-token failure becomes one line with the fix", () => {
    const noisy = Array.from({ length: 40 }, () => codexLog).join("\n");
    const out = describeAgentFailure({ stdout: "", stderr: noisy }, ctx);
    expect(out).toBe(
      "Codex is not signed in (its token could not be refreshed). Run `codex login`, or pass --harness <other> (configured: claude-code).",
    );
  });

  test("Codex unparseable token", () => {
    const out = describeAgentFailure(
      { stdout: "", stderr: "Could not parse your authentication token" },
      ctx,
    );
    expect(out).toContain("its token is invalid");
  });

  test("Claude Code not logged in on stdout", () => {
    const out = describeAgentFailure(
      { stdout: "Not logged in · Please run /login", stderr: "" },
      { harness: { name: "claude-code", displayName: "Claude Code" } },
    );
    expect(out).toBe(
      "Claude Code is not signed in (no login was found). Run `claude /login`, or pass --harness <other>.",
    );
  });

  test("Claude Code invalid API key", () => {
    expect(
      classifyAuthFailure({ stdout: "Invalid API key · Please run /login", stderr: "" }),
    ).toBeDefined();
  });

  test("generic 401 fallback without a known login command", () => {
    const out = describeAgentFailure(
      { stdout: "", stderr: "HTTP 401 Unauthorized" },
      { harness: { name: "mystery", displayName: "Mystery" } },
    );
    expect(out).toStartWith(
      "Mystery is not signed in (the request was unauthorized). Sign in to it",
    );
  });

  test("a 401 mentioned only in stdout is not an auth failure", () => {
    const stdout = "Story: fix the 401 Unauthorized bug on login";
    expect(classifyAuthFailure({ stdout, stderr: "boom", exitCode: 1 })).toBeUndefined();
    expect(describeAgentFailure({ stdout, stderr: "boom" }, ctx)).toBe("boom");
  });

  test("a max-turns run (exit 0) is never classified as auth", () => {
    const out = describeAgentFailure(
      { stdout: "", stderr: "HTTP 401 Unauthorized", exitCode: 0, maxTurnsReached: true },
      ctx,
    );
    expect(out).not.toContain("not signed in");
  });

  test("unknown errors are de-duplicated and capped to the last lines", () => {
    const lines = [
      "first",
      ...Array.from({ length: 50 }, () => "retrying"),
      "a",
      "b",
      "c",
      "d",
      "boom",
    ];
    const out = describeAgentFailure({ stdout: "", stderr: lines.join("\n") });
    expect(out.split("\n")).toEqual(["a", "b", "c", "d", "boom"]);
  });

  test("unrelated failure is not misclassified", () => {
    expect(classifyAuthFailure({ stdout: "", stderr: "boom" })).toBeUndefined();
  });
});
