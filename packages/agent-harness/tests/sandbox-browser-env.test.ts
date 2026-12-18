import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { chromiumSandboxEnv } from "../src/sandbox/browser-env.js";
import { NativeSandboxProvider } from "../src/sandbox/providers/native.js";

const linux = { platform: "linux" as const, find: () => "/usr/bin/chromium" };

describe("chromiumSandboxEnv", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "browser-env-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("points browser tools at a --no-sandbox launcher on Linux", () => {
    const env = chromiumSandboxEnv(dir, {}, linux)!;
    const launcher = join(dir, "chromium");
    expect(env).toEqual({
      AGENT_BROWSER_ARGS: "--no-sandbox",
      AGENT_BROWSER_SOCKET_DIR: join(dir, "agent-browser"),
      DEVINTERN_CHROMIUM: launcher,
      PUPPETEER_EXECUTABLE_PATH: launcher,
      CHROME_PATH: launcher,
    });
    expect(statSync(launcher).mode & 0o111).not.toBe(0);
    expect(readFileSync(launcher, "utf8")).toContain(`exec '/usr/bin/chromium' --no-sandbox "$@"`);
  });

  test("the launcher passes --no-sandbox before the caller's args", () => {
    // A stand-in browser that prints its argv, so the launcher really runs.
    const fake = join(dir, "fake browser's");
    writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(fake, 0o755);
    const env = chromiumSandboxEnv(dir, {}, { platform: "linux", find: () => fake })!;
    const run = spawnSync(env.DEVINTERN_CHROMIUM!, ["--headless=new", "a b"], { encoding: "utf8" });
    expect(run.stdout.split("\n").filter(Boolean)).toEqual([
      "--no-sandbox",
      "--headless=new",
      "a b",
    ]);
  });

  test("keeps values the user already set", () => {
    const env = chromiumSandboxEnv(
      dir,
      { PUPPETEER_EXECUTABLE_PATH: "/opt/chrome", CHROME_PATH: "/opt/chrome" },
      linux,
    )!;
    expect(env.PUPPETEER_EXECUTABLE_PATH).toBeUndefined();
    expect(env.CHROME_PATH).toBeUndefined();
    expect(env.DEVINTERN_CHROMIUM).toBe(join(dir, "chromium"));
  });

  test("appends to existing agent-browser args once", () => {
    expect(
      chromiumSandboxEnv(dir, { AGENT_BROWSER_ARGS: "--lang=en" }, linux)!.AGENT_BROWSER_ARGS,
    ).toBe("--lang=en\n--no-sandbox");
    expect(
      chromiumSandboxEnv(dir, { AGENT_BROWSER_ARGS: "--lang=en,--no-sandbox" }, linux)!
        .AGENT_BROWSER_ARGS,
    ).toBeUndefined();
  });

  test("without a system Chromium only agent-browser is adjusted", () => {
    const env = chromiumSandboxEnv(dir, {}, { platform: "linux", find: () => null });
    expect(env).toEqual({
      AGENT_BROWSER_ARGS: "--no-sandbox",
      AGENT_BROWSER_SOCKET_DIR: join(dir, "agent-browser"),
    });
  });

  test("keeps an agent-browser socket dir the user set", () => {
    const env = chromiumSandboxEnv(dir, { AGENT_BROWSER_SOCKET_DIR: "/srv/ab" }, linux)!;
    expect(env.AGENT_BROWSER_SOCKET_DIR).toBeUndefined();
  });

  test("does nothing on macOS, where Chromium's own sandbox works", () => {
    expect(chromiumSandboxEnv(dir, {}, { platform: "darwin", find: linux.find })).toBeUndefined();
  });
});

describe.if(process.platform === "linux")("NativeSandboxProvider browser env", () => {
  test("claude-code runs get the Chromium overlay next to the Bun overlay", async () => {
    const wrapped = new NativeSandboxProvider().wrapCommand("/usr/bin/claude", [], {
      writablePaths: ["/work/repo"],
      network: "open",
      workingDir: "/work/repo",
      harnessName: "claude-code",
      env: {},
    });
    try {
      expect(wrapped.env?.AGENT_BROWSER_ARGS).toBe("--no-sandbox");
    } finally {
      await wrapped.cleanup?.();
    }
  });
});
