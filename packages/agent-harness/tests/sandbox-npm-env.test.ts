import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { npmSandboxOverlay, sandboxNpmEnv } from "../src/sandbox/npm-env.js";
import { NativeSandboxProvider } from "../src/sandbox/providers/native.js";
import { NonoSandboxProvider } from "../src/sandbox/providers/nono.js";
import type { SandboxPolicy, WrappedCommand } from "../src/sandbox/types.js";
import { resetCacheWarnings } from "../src/sandbox/workspace-cache.js";

let root: string;
let base: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "npm-env-")));
  base = join(root, "cache");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("sandboxNpmEnv", () => {
  test("creates private directories with mode 0700", () => {
    const npm = sandboxNpmEnv(base, "/repos/a");
    expect(npm.env.npm_config_cache).toBe(join(npm.writablePath, "cache"));
    for (const path of [base, npm.writablePath, npm.env.npm_config_cache]) {
      expect(statSync(path).mode & 0o777).toBe(0o700);
    }
  });

  test("gives each workspace its own stable cache", () => {
    const a = sandboxNpmEnv(base, "/repos/a");
    const b = sandboxNpmEnv(base, "/repos/b");
    expect(a.writablePath).not.toBe(b.writablePath);
    expect(sandboxNpmEnv(base, "/repos/a")).toEqual(a);
  });

  test("rejects a symlinked base", () => {
    const target = join(root, "target");
    mkdirSync(target);
    symlinkSync(target, base);
    expect(() => sandboxNpmEnv(base, "/repos/a")).toThrow(/symlinked npm cache/);
  });

  test("discards caches unused for 30 days, for this and other workspaces", () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    const a = sandboxNpmEnv(base, "/repos/a");
    const b = sandboxNpmEnv(base, "/repos/b");
    const stale = join(b.env.npm_config_cache, "stale");
    writeFileSync(stale, "");
    for (const npm of [a, b]) utimesSync(join(npm.writablePath, ".last-used"), old, old);

    sandboxNpmEnv(base, "/repos/b");
    expect(existsSync(a.writablePath)).toBe(false);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(b.env.npm_config_cache)).toBe(true);
  });
});

describe("npmSandboxOverlay", () => {
  test("keeps a configured cache only when the sandbox can write to it", () => {
    const npm = sandboxNpmEnv(base, "/repos/a");
    const writable = join(root, "writable");
    const mine = join(writable, "npm");

    expect(npmSandboxOverlay(npm, [writable], { NPM_CONFIG_CACHE: mine })).toMatchObject({
      env: {},
      usesCache: false,
    });
    for (const childEnv of [{}, { npm_config_cache: "" }, { npm_config_cache: "/home/u/.npm" }]) {
      expect(npmSandboxOverlay(npm, [writable], childEnv)).toMatchObject({
        env: npm.env,
        usesCache: true,
      });
    }
  });

  test("replaces every spelling npm would read", () => {
    const npm = sandboxNpmEnv(base, "/repos/a");
    const cache = npm.env.npm_config_cache;
    expect(npmSandboxOverlay(npm, [], { NPM_CONFIG_CACHE: "/home/u/.npm" }).env).toEqual({
      npm_config_cache: cache,
      NPM_CONFIG_CACHE: cache,
    });
  });
});

/** Writable roots in the invocation a provider generated. */
type ReadGrants = (wrapped: WrappedCommand) => string[];

const nonoGrants: ReadGrants = ({ args }) =>
  args.filter((_, i) => i > 0 && i < args.indexOf("--") && args[i - 1] === "--allow");
const claudeGrants: ReadGrants = ({ args }) =>
  JSON.parse(readFileSync(args[args.indexOf("--settings") + 1] as string, "utf8")).sandbox
    .filesystem.allowWrite;
const codexGrants: ReadGrants = ({ args }) => {
  const prefix = "sandbox_workspace_write.writable_roots=";
  return JSON.parse(args.find((arg) => arg.startsWith(prefix))!.slice(prefix.length));
};

describe.each([
  ["native", "claude-code", () => new NativeSandboxProvider(), claudeGrants],
  ["native", "codex", () => new NativeSandboxProvider(), codexGrants],
  ["nono", "claude-code", () => new NonoSandboxProvider(process.env), nonoGrants],
] as const)("%s provider with %s", (_name, harnessName, createProvider, readGrants) => {
  const originalHome = process.env.HOME;
  let home: string;
  let workingDir: string;

  beforeEach(() => {
    home = join(root, "home");
    workingDir = join(root, "repo");
    mkdirSync(join(home, ".npm"), { recursive: true });
    mkdirSync(workingDir);
    process.env.HOME = home;
    resetCacheWarnings();
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    resetCacheWarnings();
  });

  async function wrap(env: NodeJS.ProcessEnv = {}) {
    const policy: SandboxPolicy = {
      writablePaths: [workingDir],
      network: "open",
      workingDir,
      harnessName,
      env: { HOME: home, PATH: process.env.PATH, ...env },
    };
    const wrapped = createProvider().wrapCommand("/usr/bin/agent", [], policy);
    const grants = readGrants(wrapped);
    await wrapped.cleanup?.();
    return { env: wrapped.env, grants };
  }

  test("points npm at a granted private cache and leaves ~/.npm read-only", async () => {
    const { env, grants } = await wrap({ npm_config_cache: join(home, ".npm") });
    const cacheRoot = sandboxNpmEnv(undefined, workingDir).writablePath;
    expect(cacheRoot.startsWith(join(home, ".cache", "devintern", "npm"))).toBe(true);
    expect(env?.npm_config_cache).toBe(join(cacheRoot, "cache"));
    expect(grants).toContain(cacheRoot);
    expect(grants).not.toContain(join(home, ".npm"));
  });

  test("keeps a configured cache inside a writable path", async () => {
    const { env } = await wrap({ npm_config_cache: join(workingDir, ".npm-cache") });
    expect(env?.npm_config_cache).toBeUndefined();
  });

  test("warns and still wraps when only the npm cache cannot be created", async () => {
    mkdirSync(join(home, ".cache", "devintern"), { recursive: true });
    writeFileSync(join(home, ".cache", "devintern", "npm"), "");
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
    try {
      const { env } = await wrap();
      expect(env?.npm_config_cache).toBeUndefined();
      expect(env?.BUN_INSTALL).toBeDefined();
      await wrap();
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings.filter((w) => w.includes("npm cache unavailable"))).toHaveLength(1);
  });
});
