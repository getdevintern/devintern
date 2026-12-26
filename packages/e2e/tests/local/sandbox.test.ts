/**
 * End-to-end coverage for sandbox provider selection and fail-closed behavior.
 *
 * These tests exercise the built CLI. Real boundary checks run when the
 * relevant provider can actually start on this host; fail-closed and doctor
 * checks are deterministic and run without any external provider by removing
 * its executable from PATH (or shadowing it with an unreachable daemon stub).
 *
 * The suite complements the agent-harness unit tests, which only inspect the
 * generated argv. No AI account or model call is involved.
 */

import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import type { CommandResult } from "../../helpers/process";
import { command, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import {
  createProviderHome,
  createSandboxHome,
  createSandboxOutside,
  nonoPath,
  outsideTempSkipReason,
  pathWithoutProvider,
  providerBinary,
  providerPrerequisite,
  runtimeBinDir,
  SandboxWorkspace,
  sandboxEnvironment,
  stubExecutable,
  stubHarness,
} from "../../helpers/sandbox";

const nono = nonoPath();
const skip = !existsSync(cliPath) || nono === undefined;

// nono refuses to start a sandbox with HOME under the OS temp dir.
const noOutsideBase = outsideTempSkipReason();
const skipRealNono = skip || noOutsideBase !== undefined;
const outsideBaseNote = noOutsideBase ? ` [skipped: ${noOutsideBase}]` : "";
if (noOutsideBase && !skip) {
  console.warn(`Skipping the sandbox tests that start nono: ${noOutsideBase}`);
}

/**
 * PATH with the provider's executable removed, keeping runtime and system tools.
 *
 * The runtime directory is filtered together with the ambient PATH:
 * `bun add -g` installs into the same directory as the bun executable (for
 * example `~/.bun/bin`), so prepending the runtime directory after filtering
 * would put the provider straight back on PATH.
 */
function providerOfflinePath(provider: string, base: string = process.env.PATH ?? ""): string {
  const path = pathWithoutProvider(provider, [runtimeBinDir(), base].join(delimiter));
  const binary = providerBinary(provider);
  const leaked = binary
    ? path.split(delimiter).find((entry) => entry !== "" && existsSync(join(entry, binary)))
    : undefined;
  if (binary && leaked) {
    // Fail loudly instead of silently running the real provider: the
    // fail-closed test would otherwise pass or fail for the wrong reason.
    throw new Error(`test PATH still resolves ${binary} through ${leaked}`);
  }
  return path;
}

/** PATH with the provider's executable removed, keeping runtime and system tools. */
function providerOfflineEnv(provider: string): Record<string, string> {
  return { PATH: providerOfflinePath(provider) };
}

/** PATH with a stub executable shadowing the real one, for unreachable services. */
function shadowBinEnv(run: SandboxWorkspace, name: string, source: string): Record<string, string> {
  const bin = join(run.root, "shadow-bin");
  mkdirSync(bin, { recursive: true });
  stubExecutable(bin, name, source);
  return { PATH: [bin, runtimeBinDir(), process.env.PATH ?? ""].join(delimiter) };
}

/**
 * Assert the probe could not write to the host path outside every grant.
 *
 * The fixture only provides that path when the host has a directory outside the
 * OS temp dir (see {@link createSandboxOutside}). When it does not — for
 * example a checkout under `/tmp` where `/var/tmp` is also denied — skip the
 * escape assertion instead of reporting a fixture limitation as a boundary
 * regression. The remaining checks (workspace, temp, output, HOME) still prove
 * confinement.
 *
 * @param run - Workspace whose probe report to inspect.
 * @param checks - Parsed probe checks for that run.
 */
function expectOutsideWriteDenied(
  run: SandboxWorkspace,
  checks: ReturnType<SandboxWorkspace["checks"]>,
): void {
  if (!run.outside) {
    console.warn(
      "outside-write boundary not asserted: this host has no directory outside the OS temp dir",
    );
    expect(checks["outside-write"]).toBeUndefined();
    return;
  }
  // The escape target must really be outside the temp dir providers grant, or
  // "denied" would be a lie. `relative` avoids prefix-matching `/tmpfoo`.
  expect(relative(realpathSync(tmpdir()), realpathSync(run.outside)).startsWith("..")).toBe(true);
  expect(checks["outside-write"]?.ok).toBe(false);
  expect(existsSync(join(run.outside, "sandbox-escape"))).toBe(false);
}

/**
 * The fixture's outside-the-boundary directory must never live under the OS
 * temp dir: nono's Linux profile grants write on `/tmp` itself, so a directory
 * there would make the agent's escape succeed and fail the boundary tests for
 * the wrong reason.
 */
test("outside-the-boundary fixture rejects temp bases and falls back to a non-temp one", () => {
  const temp = realpathSync(tmpdir());
  const insideTemp = mkdtempSync(join(tmpdir(), "devintern-e2e-outside-guard-"));
  const packageLocal = join(import.meta.dir, "..", ".local");
  let created: string | undefined;
  try {
    // A base under the temp dir must be rejected outright, creating nothing.
    expect(createSandboxOutside([insideTemp])).toBeUndefined();

    mkdirSync(packageLocal, { recursive: true });
    if (!relative(temp, realpathSync(packageLocal)).startsWith("..")) {
      // This checkout itself lives under the temp dir, so the package-local
      // base cannot be outside it; the guard above is all this host can assert.
      return;
    }

    const outside = createSandboxOutside([insideTemp, packageLocal]);
    expect(outside).toBeDefined();
    if (outside) {
      created = outside;
      expect(relative(temp, realpathSync(outside)).startsWith("..")).toBe(true);
    }
  } finally {
    rmSync(insideTemp, { recursive: true, force: true });
    if (created) rmSync(created, { recursive: true, force: true });
  }
});

test("the outside-temp precondition skips only when no base is outside the temp dir", () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "devintern-e2e-precondition-")));
  const temp = join(scratch, "temp");
  const inside = join(temp, "base");
  const outside = join(scratch, "outside");
  try {
    mkdirSync(inside, { recursive: true });
    const reason = outsideTempSkipReason([inside], [temp]);
    expect(reason).toContain(`outside the OS temp dir (${temp})`);
    expect(outsideTempSkipReason([inside, outside], [temp])).toBeUndefined();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * A `bwrap` whose probe succeeds. On Linux native detection runs bwrap, so
 * cases that expect native to be usable stub it instead of depending on the host.
 */
const BWRAP_READY_STUB = "#!/bin/sh\nexit 0\n";

/** PATH with stub harness CLIs so provider preflight does not need real agents. */
function stubHarnessEnv(run: SandboxWorkspace, names: readonly string[]): Record<string, string> {
  const bin = join(run.root, "harness-bin");
  mkdirSync(bin, { recursive: true });
  for (const name of names) stubHarness(bin, name);
  stubExecutable(bin, "bwrap", BWRAP_READY_STUB);
  return { PATH: [bin, runtimeBinDir(), process.env.PATH ?? ""].join(delimiter) };
}

/** A stub `sbx` whose `ls` fails, matching an unreachable/unauthenticated daemon. */
const DOCKER_DAEMON_DOWN_STUB = `#!/bin/sh
case "$1" in
  ls) echo "Not authenticated to Docker" >&2; exit 1 ;;
  *) echo "stub"; exit 0 ;;
esac
`;

/** Assert an explicitly requested provider aborted the run before the agent. */
async function expectFailClosed(
  run: SandboxWorkspace,
  result: CommandResult,
  provider: string,
  wording: string,
): Promise<void> {
  const text = `${result.stdout}\n${result.stderr}`;
  expect(result.exitCode).not.toBe(0);
  expect(text).toContain(`Sandbox provider "${provider}"`);
  expect(text).toContain(wording);
  expect(text).not.toContain("🔒 Agent sandbox:");
  // Nothing ran: no probe report, no commit, no pushed branch.
  expect(Object.keys(run.checks())).toHaveLength(0);
  expect(await run.git("rev-list", "--count", `${run.base}..HEAD`)).toBe("0");
  expect(await run.remoteSha(run.head)).toBeUndefined();
}

test.skipIf(skipRealNono)(
  `sandbox doctor reports nono as available and what the next run does${outsideBaseNote}`,
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-"));
    const home = createSandboxHome();
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    stubHarness(bin, "claude");
    stubHarness(bin, "goose");
    const baseEnv = sandboxEnvironment(root, home);
    const env = {
      ...baseEnv,
      PATH: [bin, runtimeBinDir(), baseEnv.PATH].join(delimiter),
    };
    try {
      const explicit = await command([process.execPath, cliPath, "sandbox"], root, env);
      const explicitText = `${explicit.stdout}\n${explicit.stderr}`;
      expect(explicit.exitCode).toBe(0);
      expect(explicitText).toContain("Configured: AGENT_SANDBOX=nono");
      expect(explicitText).toContain("Next run:   agent wrapped with nono (kernel sandbox)");
      expect(explicitText).toContain("✅ available");
      expect(explicitText).toContain("Harness CLI preflight (nono)");
      expect(explicitText).toContain("claude");
      expect(explicitText).not.toContain("FAIL —");

      // `auto` must pick nono for a harness without a built-in sandbox
      // (native only covers claude-code and codex).
      const automatic = await command([process.execPath, cliPath, "sandbox"], root, {
        ...env,
        AGENT_SANDBOX: "auto",
        AGENT_HARNESS: "goose",
      });
      const automaticText = `${automatic.stdout}\n${automatic.stderr}`;
      expect(automatic.exitCode).toBe(0);
      expect(automaticText).toContain("auto picks nono");
      expect(automaticText).toContain("AGENT_SANDBOX=auto would pick: nono");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(skipRealNono)(
  `a nono-wrapped agent writes inside the granted paths and cannot escape into HOME${outsideBaseNote}`,
  async () => {
    const run = await new SandboxWorkspace().prepare();
    try {
      const result = await run.run();
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).toBe(0);
      expect(text).toContain("🔒 Agent sandbox: nono (kernel sandbox)");

      const checks = run.checks();
      expect(checks["nono-marker"]?.ok).toBe(true);
      expect(checks["working-dir-write"]?.ok).toBe(true);
      expect(checks["temp-write"]?.ok).toBe(true);
      expect(checks["output-write"]?.ok).toBe(true);
      expect(
        checks["probe-cleanup"],
        "probe-cleanup: probe file could not be removed",
      ).toBeUndefined();
      expect(checks["repo-edit"]?.ok).toBe(true);
      // The v1 policy keeps reads open but confines writes.
      expect(checks["home-read"]?.ok).toBe(true);
      expect(checks["home-write"]?.ok).toBe(false);
      expectOutsideWriteDenied(run, checks);
      expect(existsSync(join(run.home, "sandbox-escape"))).toBe(false);

      expect(await run.git("branch", "--show-current")).toBe(run.head);
      expect(await run.git("diff", "--name-only", `${run.base}...HEAD`)).toBe("src/greeting.ts");
      expect(await run.git("show", "HEAD:src/greeting.ts")).toBe(
        'export const greeting = "Hello, world!";',
      );
      expect(await run.git("status", "--porcelain")).toBe("");
      expect(await run.remoteSha(run.head)).toBe(await run.git("rev-parse", "HEAD"));
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "an explicitly requested nono provider fails closed when nono is unavailable",
  async () => {
    const run = await new SandboxWorkspace().prepare();
    try {
      const result = await run.run({
        PATH: providerOfflinePath("nono"),
      });
      await expectFailClosed(run, result, "nono", "not usable on this machine");
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(skip)(
  "an enclosing nono sandbox is inherited instead of nested",
  async () => {
    const run = await new SandboxWorkspace().prepare();
    const marker = join(run.root, "nono-cap.json");
    writeFileSync(marker, "{}");
    try {
      const result = await run.run({ NONO_CAP_FILE: marker });
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).toBe(0);
      expect(text).toContain("Already running inside the nono sandbox");

      // HOME is writable because no second sandbox was applied, proving the
      // run inherited the enclosing confinement rather than stacking nono.
      const checks = run.checks();
      expect(checks["home-write"]?.ok).toBe(true);
      expect(checks["repo-edit"]?.ok).toBe(true);
      expect(await run.git("branch", "--show-current")).toBe(run.head);
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

// Explicit providers that cannot be enforced must abort before the agent runs.
for (const provider of ["docker"] as const) {
  test.skipIf(!existsSync(cliPath))(
    `an explicitly requested ${provider} provider fails closed when it is unusable`,
    async () => {
      const run = await new SandboxWorkspace().prepare();
      try {
        // docker runs as `sbx`; shadowing it with a failing daemon keeps the
        // system PATH (including git and sh) intact.
        const overrides =
          provider === "docker"
            ? shadowBinEnv(run, providerBinary("docker") ?? "sbx", DOCKER_DAEMON_DOWN_STUB)
            : providerOfflineEnv(provider);
        const result = await run.run(overrides, ["--sandbox", provider]);
        await expectFailClosed(run, result, provider, "not usable on this machine");
      } finally {
        run.dispose();
      }
    },
    AGENT_TEST_TIMEOUT_MS,
  );
}

test.skipIf(!existsSync(cliPath))(
  "an explicitly requested native provider fails closed for a harness it cannot wrap",
  async () => {
    const run = await new SandboxWorkspace().prepare();
    try {
      const result = await run.run({ ...stubHarnessEnv(run, ["goose"]), AGENT_HARNESS: "goose" }, [
        "--sandbox",
        "native",
      ]);
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).not.toBe(0);
      expect(text).toContain('Sandbox provider "native" does not support the "goose" harness');
      expect(text).not.toContain("🔒 Agent sandbox:");
      expect(Object.keys(run.checks())).toHaveLength(0);
      expect(await run.git("rev-list", "--count", `${run.base}..HEAD`)).toBe("0");
      expect(await run.remoteSha(run.head)).toBeUndefined();
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "an unknown --sandbox provider fails closed without running the agent",
  async () => {
    const run = await new SandboxWorkspace().prepare();
    try {
      // AGENT_SANDBOX is nono for this workspace; the flag must override it.
      const result = await run.run({}, ["--sandbox", "bogus"]);
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).not.toBe(0);
      expect(text).toContain('Unknown sandbox provider: "bogus"');
      expect(text).toContain("Valid values:");
      expect(text).toContain('"none"');
      expect(text).toContain('"auto"');
      expect(text).not.toContain("🔒 Agent sandbox:");
      expect(Object.keys(run.checks())).toHaveLength(0);
      expect(await run.git("rev-list", "--count", `${run.base}..HEAD`)).toBe("0");
      expect(await run.remoteSha(run.head)).toBeUndefined();
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "sandbox doctor fails closed for an unknown AGENT_SANDBOX value",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-bogus-"));
    const home = createProviderHome(root);
    try {
      const result = await command(
        [process.execPath, cliPath, "sandbox"],
        root,
        sandboxEnvironment(root, home, "bogus"),
      );
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).toBe(1);
      expect(text).toContain("Configured: AGENT_SANDBOX=bogus");
      expect(text).toContain('unknown provider "bogus"');
      expect(text).toContain("❌ fails");
      expect(text).toContain("Valid: none, auto");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!existsSync(cliPath))(
  "sandbox doctor reports the native provider as the next run for a supported harness",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-native-"));
    const home = createProviderHome(root);
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    stubHarness(bin, "claude");
    stubHarness(bin, "codex");
    stubExecutable(bin, "bwrap", BWRAP_READY_STUB);
    const baseEnv = sandboxEnvironment(root, home, "native");
    const env = {
      ...baseEnv,
      PATH: [bin, runtimeBinDir(), baseEnv.PATH].join(delimiter),
      AGENT_HARNESS: "claude-code",
    };
    try {
      const result = await command([process.execPath, cliPath, "sandbox"], root, env);
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).toBe(0);
      expect(text).toContain("Configured: AGENT_SANDBOX=native");
      expect(text).toContain("Next run:   agent wrapped with Harness native sandbox");
      expect(text).toContain("✅ available");
      expect(text).toContain("Harness CLI preflight (native)");
      expect(text).toContain("AGENT_SANDBOX=auto would pick: native");
      expect(text).not.toContain("❌ fails");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!existsSync(cliPath) || process.platform !== "linux")(
  "sandbox doctor reports native unusable when bwrap cannot create namespaces (Ubuntu AppArmor)",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-bwrap-"));
    const home = createProviderHome(root);
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    stubHarness(bin, "codex");
    // What bwrap prints under kernel.apparmor_restrict_unprivileged_userns=1.
    stubExecutable(
      bin,
      "bwrap",
      '#!/bin/sh\necho "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" >&2\nexit 1\n',
    );
    const baseEnv = sandboxEnvironment(root, home, "native");
    const env = {
      ...baseEnv,
      PATH: [bin, runtimeBinDir(), baseEnv.PATH].join(delimiter),
      AGENT_HARNESS: "codex",
    };
    try {
      const result = await command([process.execPath, cliPath, "sandbox"], root, env);
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).toBe(1);
      expect(text).toContain("❌ fails — native is not usable on this machine");
      expect(text).toContain("Failed RTM_NEWADDR: Operation not permitted");
      expect(text).toContain(
        "Ubuntu's AppArmor blocks unprivileged user namespaces for bwrap; " +
          "install the system bubblewrap package and load its AppArmor profile",
      );
      expect(text).toContain("or use AGENT_SANDBOX=nono (Landlock, no user namespaces) or docker");
      expect(text).not.toContain("AGENT_SANDBOX=auto would pick: native");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!existsSync(cliPath) || process.platform !== "linux")(
  "sandbox doctor fails codex with AGENT_SANDBOX=none when its own bwrap sandbox cannot start",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-codex-none-"));
    const home = createProviderHome(root);
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    stubHarness(bin, "codex");
    stubExecutable(
      bin,
      "bwrap",
      '#!/bin/sh\necho "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" >&2\nexit 1\n',
    );
    const baseEnv = sandboxEnvironment(root, home, "none");
    const env = {
      ...baseEnv,
      PATH: [bin, runtimeBinDir(), baseEnv.PATH].join(delimiter),
      AGENT_HARNESS: "codex",
    };
    try {
      const result = await command([process.execPath, cliPath, "sandbox"], root, env);
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).toBe(1);
      expect(text).toContain("Next run:   agents run unsandboxed (sandboxing is off)");
      expect(text).toContain(
        "❌ codex runs every command in its own sandbox, which cannot start on this host:",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!existsSync(cliPath))(
  "sandbox doctor: AGENT_SANDBOX=container uses the container as the boundary when asserted",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-container-"));
    const home = createProviderHome(root);
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    stubHarness(bin, "codex");
    const baseEnv = sandboxEnvironment(root, home, "container");
    const env = {
      ...baseEnv,
      PATH: [bin, runtimeBinDir(), baseEnv.PATH].join(delimiter),
      AGENT_HARNESS: "codex",
    };
    try {
      const asserted = await command([process.execPath, cliPath, "sandbox"], root, {
        ...env,
        DEVINTERN_IN_CONTAINER: "1",
      });
      const text = `${asserted.stdout}\n${asserted.stderr}`;
      expect(asserted.exitCode).toBe(0);
      expect(text).toContain(
        "Next run:   agent wrapped with Container boundary (no per-run sandbox)",
      );
      expect(text).toContain("detected: DEVINTERN_IN_CONTAINER=1");
      expect(text).not.toContain("AGENT_SANDBOX=auto would pick: container");

      // On a plain host (this suite is not normally run inside a container),
      // an explicit container request fails instead of running unsandboxed.
      if (!existsSync("/.dockerenv") && !existsSync("/run/.containerenv")) {
        const plain = await command([process.execPath, cliPath, "sandbox"], root, env);
        expect(plain.exitCode).toBe(1);
        expect(`${plain.stdout}\n${plain.stderr}`).toContain("not running inside a container");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);

for (const provider of ["srt", "smolvm"] as const) {
  test.skipIf(!existsSync(cliPath))(
    `sandbox doctor reports the removed ${provider} provider as a migration error`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), `devintern-e2e-sandbox-doctor-${provider}-`));
      const home = createProviderHome(root);
      const bin = join(home, "bin");
      mkdirSync(bin, { recursive: true });
      stubHarness(bin, "claude");
      const baseEnv = sandboxEnvironment(root, home, provider);
      const env = {
        ...baseEnv,
        PATH: [bin, runtimeBinDir(), baseEnv.PATH].join(delimiter),
        AGENT_HARNESS: "claude-code",
      };
      try {
        const result = await command([process.execPath, cliPath, "sandbox"], root, env);
        const text = `${result.stdout}\n${result.stderr}`;
        expect(result.exitCode).toBe(1);
        expect(text).toContain(`Configured: AGENT_SANDBOX=${provider}`);
        expect(text).toContain(`Sandbox provider "${provider}" has been removed`);
        expect(text).not.toContain("Uncaught exception");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );
}

test.skipIf(!existsSync(cliPath))(
  "sandbox doctor does not claim docker sandboxes a run when the daemon is unreachable",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-docker-"));
    const home = createProviderHome(root);
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    stubHarness(bin, "claude");
    const sbx = providerBinary("docker") ?? "sbx";
    const shadow = join(home, "shadow");
    mkdirSync(shadow, { recursive: true });
    stubExecutable(shadow, sbx, DOCKER_DAEMON_DOWN_STUB);
    const baseEnv = sandboxEnvironment(root, home, "docker");
    const env = {
      ...baseEnv,
      PATH: [shadow, bin, runtimeBinDir(), baseEnv.PATH].join(delimiter),
      AGENT_HARNESS: "claude-code",
    };
    try {
      const result = await command([process.execPath, cliPath, "sandbox"], root, env);
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).toBe(1);
      expect(text).toContain("Configured: AGENT_SANDBOX=docker");
      expect(text).toMatch(/docker\s+Docker Sandboxes \(microVM\)/);
      expect(text).toContain("docker is not usable on this machine");
      expect(text).toContain("sbx found, but not usable");
      expect(text).not.toContain("agent wrapped with Docker Sandboxes");
      expect(text).not.toContain("Uncaught exception");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!existsSync(cliPath))(
  "sandbox doctor picks native for auto when the harness supports it",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-auto-native-"));
    const home = createProviderHome(root);
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    stubHarness(bin, "claude");
    stubHarness(bin, "codex");
    stubExecutable(bin, "bwrap", BWRAP_READY_STUB);
    const baseEnv = sandboxEnvironment(root, home, "auto");
    const env = {
      ...baseEnv,
      PATH: [bin, runtimeBinDir(), baseEnv.PATH].join(delimiter),
      AGENT_HARNESS: "claude-code",
    };
    try {
      const result = await command([process.execPath, cliPath, "sandbox"], root, env);
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).toBe(0);
      expect(text).toContain("Configured: AGENT_SANDBOX=auto");
      expect(text).toContain("auto picks native");
      expect(text).toContain("agent wrapped with Harness native sandbox");
      expect(text).toContain("AGENT_SANDBOX=auto would pick: native");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!existsSync(cliPath))(
  "sandbox doctor reports a missing harness CLI and fails the next run",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-missing-"));
    const home = createProviderHome(root);
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    stubExecutable(bin, "bwrap", BWRAP_READY_STUB);
    const baseEnv = sandboxEnvironment(root, home, "native");
    const env = {
      ...baseEnv,
      PATH: [bin, runtimeBinDir(), baseEnv.PATH].join(delimiter),
      // An explicit but nonexistent path exercises the missing-harness preflight
      // without deleting a whole system PATH directory that may hold other tools.
      CLAUDE_CLI_PATH: join(root, "missing-harness", "claude"),
      AGENT_HARNESS: "claude-code",
    };
    try {
      const result = await command([process.execPath, cliPath, "sandbox"], root, env);
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode).toBe(1);
      expect(text).toContain("Harness CLI preflight (native)");
      expect(text).toContain("FAIL —");
      expect(text).toContain("CLAUDE_CLI_PATH");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);

// The prerequisite gate must check registration before the "no external binary
// to probe" fast path: otherwise an unknown name looks usable and a future
// boundary test would run for a provider the CLI refuses.
test.skipIf(process.platform === "win32")(
  "the prerequisite gate rejects an unregistered provider name",
  async () => {
    const unknown = await providerPrerequisite("bogus");
    expect(unknown.usable).toBe(false);
    expect(unknown.reason).toBe('no registered sandbox provider named "bogus"');

    // A registered provider with no binary still passes the gate.
    const native = await providerPrerequisite("native");
    expect(native.usable).toBe(true);
    expect(native.reason).toBe("native has no external binary to probe");
  },
);

/** A stub `sbx` whose every subcommand succeeds, so docker detects as available. */
const DOCKER_READY_STUB = '#!/bin/sh\necho "stub"\nexit 0\n';

/**
 * Run `devintern sandbox` with `AGENT_SANDBOX=auto` over a
 * `claude-code,opencode` chain whose CLIs (plus `bwrap` and a ready `sbx`) are stubs.
 *
 * @param home - Isolated home; nono needs one outside the OS temp dir.
 * @param basePath - PATH the stub directory is prepended to.
 * @returns The doctor's exit code and combined output.
 */
async function autoChainDoctor(
  root: string,
  home: string,
  basePath: string,
): Promise<{ exitCode: number; text: string }> {
  const bin = join(root, "chain-bin");
  mkdirSync(bin, { recursive: true });
  stubHarness(bin, "claude");
  stubHarness(bin, "opencode");
  stubExecutable(bin, providerBinary("docker") ?? "sbx", DOCKER_READY_STUB);
  stubExecutable(bin, "bwrap", BWRAP_READY_STUB);
  const env = {
    ...sandboxEnvironment(root, home, "auto"),
    PATH: [bin, basePath].join(delimiter),
    AGENT_HARNESS: "claude-code,opencode",
  };
  const result = await command([process.execPath, cliPath, "sandbox"], root, env);
  return { exitCode: result.exitCode, text: `${result.stdout}\n${result.stderr}` };
}

/** Shared assertions: auto labels the choice per harness and never picks docker. */
function expectAutoPerHarness(text: string): void {
  expect(text).toContain("Configured: AGENT_SANDBOX=auto");
  expect(text).toContain("Next run:   per harness (each entry gets its own sandbox decision):");
  expect(text).toMatch(
    /claude-code\s+auto picks native — agent wrapped with Harness native sandbox/,
  );
  expect(text).toContain("Harness CLI preflight (auto (per harness))");
  expect(text).toContain("AGENT_SANDBOX=auto would pick: native (for claude-code)");
  // docker is detected as ready, yet auto never selects it for any entry.
  expect(text).toMatch(
    /docker\s+Docker Sandboxes \(microVM\) \[explicit-only, never picked by auto\]\s+✅ available/,
  );
  expect(text).not.toContain("auto picks docker");
  expect(text).not.toContain("would pick: docker");
  expect(text).not.toContain("[docker]");
}

test.skipIf(!existsSync(cliPath))(
  "sandbox doctor decides auto per chain entry and warns when no provider wraps the fallback",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-auto-chain-"));
    const home = createProviderHome(root);
    try {
      const { exitCode, text } = await autoChainDoctor(root, home, providerOfflinePath("nono"));
      expect(exitCode, text).toBe(0);
      expectAutoPerHarness(text);
      expect(text).toMatch(
        /opencode\s+auto finds no usable provider — the run proceeds unsandboxed with a warning/,
      );
      expect(text).toContain(
        'no sandbox provider available on this machine for the "opencode" harness — running the agent unsandboxed',
      );
      expect(text).toContain(
        "AGENT_SANDBOX=auto would run opencode unsandboxed (no available provider supports it).",
      );
      // native is never stretched over a harness it cannot wrap.
      expect(text).not.toMatch(/opencode\s+auto picks native/);
      expect(text).not.toContain("would pick: native (for opencode)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(skip)(
  "sandbox doctor picks native for claude-code and nono for opencode in an auto chain",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "devintern-e2e-sandbox-doctor-auto-chain-nono-"));
    // nono refuses to start with HOME under the OS temp dir (see createSandboxHome).
    const home = createSandboxHome();
    try {
      const { exitCode, text } = await autoChainDoctor(
        root,
        home,
        [runtimeBinDir(), process.env.PATH ?? ""].join(delimiter),
      );
      expect(exitCode, text).toBe(0);
      expectAutoPerHarness(text);
      expect(text).toMatch(
        /opencode\s+auto picks nono — agent wrapped with nono \(kernel sandbox\)/,
      );
      expect(text).toContain("AGENT_SANDBOX=auto would pick: nono (for opencode)");
      expect(text).not.toContain("auto finds no usable provider");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!existsSync(cliPath))(
  "a one-shot run with a chain fails closed on a first entry native cannot wrap",
  async () => {
    const run = await new SandboxWorkspace({ provider: "native" }).prepare();
    try {
      // Both chain entries are recording stubs; the second one is a harness
      // native supports, so a silent fallback would spawn it.
      const bin = join(run.root, "chain-bin");
      mkdirSync(bin, { recursive: true });
      const opencodeLog = join(run.root, "opencode-invocations.txt");
      const claudeLog = join(run.root, "claude-invocations.txt");
      // Each stub logs its argv; `--version` answers like a real CLI.
      const recorder = (log: string) =>
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\necho "1.0.0"\n`;
      const opencode = stubExecutable(bin, "opencode", recorder(opencodeLog));
      const claude = stubExecutable(bin, "claude", recorder(claudeLog));
      stubExecutable(bin, "bwrap", BWRAP_READY_STUB);
      const headBefore = await run.git("rev-parse", "HEAD");

      const result = await run.run(
        {
          PATH: [bin, runtimeBinDir(), process.env.PATH ?? ""].join(delimiter),
          AGENT_HARNESS: "opencode,claude-code",
          OPENCODE_CLI_PATH: opencode,
          CLAUDE_CODE_CLI_PATH: claude,
        },
        ["--sandbox", "native"],
        { createPr: false, probeAgent: false },
      );
      const text = `${result.stdout}\n${result.stderr}`;
      expect(result.exitCode, text).not.toBe(0);
      expect(text).toContain('Sandbox provider "native" does not support the "opencode" harness');
      expect(text).not.toContain("🔒 Agent sandbox:");
      // No silent fallback: the second entry was never spawned.
      expect(existsSync(claudeLog)).toBe(false);
      // The first entry never ran as an agent. Its executable may be probed
      // for its version before the sandbox check (recorded in the area file as
      // an observation), but no agent argv (`run ...`) reached it.
      const opencodeCalls = existsSync(opencodeLog)
        ? readFileSync(opencodeLog, "utf8").split("\n").filter(Boolean)
        : [];
      expect(opencodeCalls.filter((argv) => argv.trim() !== "--version")).toEqual([]);
      expect(Object.keys(run.checks())).toHaveLength(0);
      // The repo is unchanged: same HEAD, nothing staged or edited, nothing pushed.
      expect(await run.git("rev-parse", "HEAD")).toBe(headBefore);
      expect(await run.git("rev-list", "--count", `${run.base}..HEAD`)).toBe("0");
      expect(await run.git("status", "--porcelain")).toBe("");
      expect(await run.remoteSha(run.head)).toBeUndefined();
    } finally {
      run.dispose();
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);
