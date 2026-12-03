import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  parseTokenDuration,
  parseWorkerAccessArgs,
  runWorkerAccess,
} from "../src/lib/observability/dashboard-access-cli";

describe("worker access token CLI", () => {
  let dir: string;
  let configPath: string;
  let out: string[];
  let err: string[];
  let clock: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "worker-access-cli-"));
    configPath = join(dir, "workspace.toml");
    writeFileSync(configPath, '[defaults]\ntracker = "jira"\n');
    out = [];
    err = [];
    clock = Date.UTC(2026, 11, 2);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(...args: string[]): number {
    return runWorkerAccess([...args, "--workspace", configPath], {
      log: (message) => out.push(message),
      error: (message) => err.push(message),
      now: () => clock,
    });
  }

  function lastJson<T>(): T {
    return JSON.parse(out.at(-1) as string) as T;
  }

  test("create shows the token once; list and revoke never do", () => {
    expect(
      run("token", "create", "--level", "act", "--label", "ci", "--expires", "30d", "--json"),
    ).toBe(0);
    const created = lastJson<{ id: string; token: string; level: string; expiresAt: string }>();
    expect(created.level).toBe("act");
    expect(created.token).toMatch(/^dvi_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/);
    expect(created.expiresAt).toBe(new Date(clock + 30 * 86_400_000).toISOString());

    out = [];
    expect(run("token", "create", "--level", "read", "--label", "dashboard script")).toBe(0);
    const textToken = /dvi_[a-f0-9]{12}_[A-Za-z0-9_-]{43}/.exec(out.join("\n"))?.[0];
    expect(textToken).toBeDefined();
    expect(out.join("\n")).toContain("it is not shown again");

    out = [];
    expect(run("token", "list", "--json")).toBe(0);
    const listed = lastJson<{ tokens: Array<Record<string, unknown>> }>().tokens;
    expect(listed.map((token) => token.label).sort()).toEqual(["ci", "dashboard script"]);
    expect(listed.every((token) => !("token" in token))).toBe(true);
    expect(run("token", "list")).toBe(0);
    clock += 31 * 86_400_000;
    expect(run("token", "list")).toBe(0);
    expect(out.join("\n")).toContain("expired");

    expect(run("token", "revoke", created.id, "--json")).toBe(0);
    expect(lastJson<{ revoked: boolean; alreadyRevoked: boolean }>()).toMatchObject({
      revoked: true,
      alreadyRevoked: false,
    });
    expect(run("token", "revoke", created.id)).toBe(0);
    expect(out.at(-1)).toContain("already revoked");
    expect(run("token", "revoke", "ffffffffffff")).toBe(1);

    const everything = [...out, ...err].join("\n");
    expect(everything).not.toContain(created.token);
    expect(everything).not.toContain(textToken as string);
  });

  test("argument errors", () => {
    expect(parseWorkerAccessArgs([])).toEqual({ kind: "help" });
    expect(parseWorkerAccessArgs(["token", "create", "--label", "x"])).toMatchObject({
      kind: "error",
      message: "--level must be one of read, act, admin.",
    });
    expect(parseWorkerAccessArgs(["token", "create", "--level", "read"])).toMatchObject({
      kind: "error",
    });
    expect(
      parseWorkerAccessArgs([
        "token",
        "create",
        "--level",
        "read",
        "--label",
        "x",
        "--expires",
        "soon",
      ]),
    ).toMatchObject({ kind: "error" });
    expect(parseWorkerAccessArgs(["token", "revoke"])).toMatchObject({ kind: "error" });
    expect(parseWorkerAccessArgs(["token", "create", "--token", "x"])).toMatchObject({
      kind: "error",
    });
    expect(parseTokenDuration("12h")).toBe(12 * 3_600_000);
    expect(parseTokenDuration("0d")).toBeNull();
  });

  test("a missing workspace.toml is an error", () => {
    const code = runWorkerAccess(["token", "list", "--workspace", join(dir, "nope.toml")], {
      log: (message) => out.push(message),
      error: (message) => err.push(message),
    });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("No workspace.toml");
  });
});
