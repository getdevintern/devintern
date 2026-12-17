import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { getHarness } from "@devintern/agent-harness";
import { cleanupStaleHarnessProbeDirs } from "../../helpers/harness-probe-cleanup";
import {
  HARNESS_PROBE_PROMPT,
  discoverHarnesses,
  probeHarnessInvocation,
} from "../../helpers/harness-invocation";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { buildProbeEnvironment, resolveProbeExecutable } from "../../helpers/harness-probe-safety";

const tempDirs: string[] = [];

afterEachCleanup(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "devintern-probe-safety-"));
  tempDirs.push(root);
  return root;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

interface FakeMise {
  env: NodeJS.ProcessEnv;
  whichLog: string;
  installLog: string;
}

/** Fake mise whose symlink shims run an install unless resolved through `which`. */
function createFakeMise(root: string, tools: Record<string, string | null>): FakeMise {
  const bin = join(root, "bin");
  const shims = join(root, "shims");
  mkdirSync(bin, { recursive: true });
  mkdirSync(shims, { recursive: true });
  const whichLog = join(root, "which.log");
  const installLog = join(root, "install.log");
  const cases = Object.entries(tools)
    .map(([name, target]) =>
      target === null
        ? `    ${shellQuote(name)}) exit 1 ;;`
        : `    ${shellQuote(name)}) printf '%s\\n' ${shellQuote(target)}; exit 0 ;;`,
    )
    .join("\n");
  const mise = join(bin, "mise");
  writeExecutable(
    mise,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${shellQuote(whichLog)}`,
      'if [ "$1" = "which" ]; then',
      '  case "$2" in',
      cases,
      "    *) exit 1 ;;",
      "  esac",
      "fi",
      `printf '%s\\n' "$0 $*" >> ${shellQuote(installLog)}`,
      "exit 42",
    ].join("\n"),
  );
  for (const name of Object.keys(tools)) {
    symlinkSync(mise, join(shims, name));
  }
  return {
    env: {
      ...process.env,
      PATH: [shims, bin, "/usr/bin", "/bin"].join(delimiter),
    },
    whichLog,
    installLog,
  };
}

/** Temporarily replace PATH and clear harness overrides for a resolver test. */
function withProcessEnv(
  updates: Record<string, string | undefined>,
  run: () => void | Promise<void>,
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(updates)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = (): void => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  return Promise.resolve().then(run).finally(restore);
}

test("resolves a mise shim to its real executable and treats missing tools as not installed", () => {
  const root = tempRoot();
  const real = join(root, "real");
  mkdirSync(real);
  const realOpencode = join(real, "opencode");
  writeExecutable(realOpencode, "#!/bin/sh\nexit 0\n");
  const fake = createFakeMise(root, { opencode: realOpencode, muse: null });

  expect(resolveProbeExecutable("opencode", fake.env)).toBe(realOpencode);
  expect(resolveProbeExecutable("muse", fake.env)).toBeUndefined();

  // A script wrapper shim (older mise) resolves the same way.
  const realScriptTool = join(real, "script-tool");
  writeExecutable(realScriptTool, "#!/bin/sh\nexit 0\n");
  const scriptFake = createFakeMise(root, { "script-tool": realScriptTool });
  const scriptShim = join(root, "shims", "script-tool");
  rmSync(scriptShim, { force: true });
  writeExecutable(
    scriptShim,
    [
      "#!/bin/sh",
      'mise use -g "script-tool" || exit 1',
      'exec mise x "script-tool" -- "script-tool" "$@"',
    ].join("\n"),
  );
  expect(resolveProbeExecutable("script-tool", scriptFake.env)).toBe(realScriptTool);

  expect(readFileSync(fake.whichLog, "utf8")).toContain("which opencode");
  expect(readFileSync(fake.whichLog, "utf8")).toContain("which muse");
  expect(existsSync(fake.installLog)).toBe(false);
  expect(existsSync(scriptFake.installLog)).toBe(false);
});

test("discoverHarnesses uses the resolved executable and skips an unresolved shim", async () => {
  const root = tempRoot();
  const real = join(root, "real");
  mkdirSync(real);
  const realOpencode = join(real, "opencode");
  writeExecutable(realOpencode, "#!/bin/sh\nexit 0\n");
  const fake = createFakeMise(root, { opencode: realOpencode, muse: null });

  await withProcessEnv(
    {
      PATH: fake.env.PATH,
      AGENT_CLI_PATH: undefined,
      OPENCODE_CLI_PATH: undefined,
      MUSE_CLI_PATH: undefined,
    },
    () => {
      const discovered = discoverHarnesses();
      const opencode = discovered.find((entry) => entry.harness.name === "opencode");
      const muse = discovered.find((entry) => entry.harness.name === "muse");
      expect(opencode?.installed).toBe(true);
      expect(opencode?.path).toBe(realOpencode);
      expect(muse?.installed).toBe(false);
      expect(muse?.path).toBe("");
      expect(existsSync(fake.installLog)).toBe(false);
    },
  );
});

test("probe runs the real CLI and its version check without invoking interpreter shims", async () => {
  const root = tempRoot();
  const real = join(root, "real");
  mkdirSync(real);
  const invocationLog = join(root, "invocations.log");
  const versionLog = join(root, "versions.log");
  const realOpencode = join(real, "opencode");
  writeExecutable(realOpencode, "#!/usr/bin/env node\n// fake opencode\n");
  const realNode = join(real, "node");
  writeExecutable(
    realNode,
    [
      "#!/bin/sh",
      'script="$1"',
      "shift",
      'if [ "$1" = "--version" ]; then',
      `  printf '%s\\n' "opencode 2.6.1" >> ${shellQuote(versionLog)}`,
      "  printf '%s\\n' \"opencode 2.6.1\"",
      "  exit 0",
      "fi",
      `printf '%s\\n' "$*" >> ${shellQuote(invocationLog)}`,
      "printf '%s\\n' \"{}\"",
      "exit 0",
    ].join("\n"),
  );
  const fake = createFakeMise(root, { opencode: realOpencode, node: realNode });
  const harness = getHarness("opencode");
  expect(harness).toBeDefined();
  const resolved = resolveProbeExecutable("opencode", fake.env);
  expect(resolved).toBe(realOpencode);

  await withProcessEnv({ PATH: fake.env.PATH }, async () => {
    const probe = await probeHarnessInvocation(
      { harness: harness!, installed: true, path: resolved! },
      { timeoutMs: 5000 },
    );
    expect(probe.exitCode).toBe(0);
    expect(probe.args).toContain(HARNESS_PROBE_PROMPT);
  });

  expect(readFileSync(versionLog, "utf8")).toContain("opencode 2.6.1");
  expect(readFileSync(invocationLog, "utf8")).toContain(HARNESS_PROBE_PROMPT);
  expect(readFileSync(fake.whichLog, "utf8")).toContain("which node");
  expect(existsSync(fake.installLog)).toBe(false);
});

test("probe environment shadows an interpreter shim beside the resolved CLI", () => {
  const root = tempRoot();
  const tools = join(root, "tools");
  const real = join(root, "real");
  mkdirSync(tools);
  mkdirSync(real);
  const invocationLog = join(root, "invocations.log");
  const realNode = join(real, "node");
  writeExecutable(
    realNode,
    ["#!/bin/sh", `printf '%s\\n' "$*" >> ${shellQuote(invocationLog)}`, "exit 0"].join("\n"),
  );
  const fake = createFakeMise(root, { node: realNode });
  const mycli = join(tools, "mycli");
  writeExecutable(mycli, "#!/usr/bin/env node\n// fake CLI\n");
  // A mixed directory: the resolved CLI lives beside an interpreter shim.
  symlinkSync(join(root, "bin", "mise"), join(tools, "node"));
  const env = { ...fake.env, PATH: [tools, fake.env.PATH].join(delimiter) };

  const resolved = resolveProbeExecutable("mycli", env);
  expect(resolved).toBe(mycli);
  const probeEnv = buildProbeEnvironment(root, resolved!, env);
  const result = spawnSync(resolved!, ["--hello"], { env: probeEnv, encoding: "utf8" });

  expect(result.status).toBe(0);
  expect(readFileSync(invocationLog, "utf8")).toContain(mycli);
  expect(readFileSync(invocationLog, "utf8")).toContain("--hello");
  expect(existsSync(fake.installLog)).toBe(false);
});

test("probe environment keeps executable entries from a relative PATH segment beside a shim", () => {
  const root = tempRoot();
  const fake = createFakeMise(root, { node: join(root, "real-node") });
  const relBin = join(root, "rel-bin");
  mkdirSync(relBin);
  writeExecutable(join(relBin, "foo"), "#!/bin/sh\nprintf 'foo-ok\\n'\n");
  symlinkSync(join(root, "bin", "mise"), join(relBin, "node"));
  // A relative PATH segment like `bin` must keep its executable entries
  // resolvable from the shadow directory under the probe root.
  const relativeBin = relative(process.cwd(), relBin);
  const env = { ...fake.env, PATH: [relativeBin, "/usr/bin", "/bin"].join(delimiter) };

  const probeEnv = buildProbeEnvironment(root, "/bin/ls", env);
  const result = spawnSync("/bin/sh", ["-c", "foo"], { env: probeEnv, encoding: "utf8" });

  expect(result.status).toBe(0);
  expect(result.stdout).toBe("foo-ok\n");
  expect(existsSync(fake.installLog)).toBe(false);
});

test("cleanup removes only old owned probe directories and never fails the suite", () => {
  const root = tempRoot();
  const oldDir = join(root, "devintern-harness-probe-old");
  const recentDir = join(root, "devintern-harness-probe-recent");
  const unrelatedDir = join(root, "other-old");
  const oldFile = join(root, "devintern-harness-probe-file");
  const symlinkTarget = join(root, "target");
  const oldSymlink = join(root, "devintern-harness-probe-link");
  mkdirSync(oldDir);
  mkdirSync(recentDir);
  mkdirSync(unrelatedDir);
  mkdirSync(symlinkTarget);
  writeFileSync(oldFile, "x");
  symlinkSync(symlinkTarget, oldSymlink);
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const path of [oldDir, unrelatedDir, symlinkTarget, oldFile]) {
    utimesSync(path, oldTime, oldTime);
  }
  // Update the symlink's own mtime without following it, so removing the
  // symlink guard would fail this test.
  lutimesSync(oldSymlink, oldTime, oldTime);

  const removed = cleanupStaleHarnessProbeDirs({ root });
  expect(removed).toEqual([oldDir]);
  expect(existsSync(oldDir)).toBe(false);
  expect(existsSync(recentDir)).toBe(true);
  expect(existsSync(unrelatedDir)).toBe(true);
  expect(existsSync(oldFile)).toBe(true);
  expect(lstatSync(oldSymlink).isSymbolicLink()).toBe(true);
  expect(existsSync(symlinkTarget)).toBe(true);
  expect(() => cleanupStaleHarnessProbeDirs({ root: join(root, "missing") })).not.toThrow();
});

test("cleanup keeps old probe directories owned by another user", () => {
  if (typeof process.getuid !== "function") return;
  const root = tempRoot();
  const oldDir = join(root, "devintern-harness-probe-other-owner");
  mkdirSync(oldDir);
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(oldDir, oldTime, oldTime);

  const removed = cleanupStaleHarnessProbeDirs({ root, uid: process.getuid() + 1 });

  expect(removed).toEqual([]);
  expect(existsSync(oldDir)).toBe(true);
});
