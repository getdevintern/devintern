/**
 * Run `codex sandbox -- <shell check>` through DevIntern's `spawnAgent` with the
 * nono provider, the same path a codex agent run takes, so the nesting guard
 * (Codex's own sandbox swapped for nono's) is exercised for real.
 * Used by .github/workflows/linux-sandbox.yml.
 *
 * Usage: bun packages/e2e/scripts/nono-codex-nested.ts <workdir> <mode>
 *   write     DevIntern's normal run (`--sandbox workspace-write`): the command
 *             must be able to write to the working directory. Prints `write-ok`.
 *   read-only DevIntern's plan/readonly run (`--sandbox read-only`): the command
 *             must read the working directory but not write to it. Prints
 *             `read-ok` and `write-blocked`.
 *   raw-nested Codex's own workspace-write sandbox nested in nono, bypassing the
 *             guard (informational; fails today).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  NonoSandboxProvider,
  buildDefaultSandboxPolicy,
  spawnAgent,
} from "@devintern/agent-harness";

const [workDir = process.cwd(), mode = "write"] = process.argv.slice(2);
const codex = Bun.which("codex");
if (!codex) throw new Error("codex not found on PATH");
const provider = new NonoSandboxProvider();
writeFileSync(join(workDir, "existing.txt"), "read-ok\n");

const checks: Record<string, string> = {
  write: "echo write-ok > written.txt && cat written.txt",
  "read-only":
    "cat existing.txt; if echo x > blocked.txt 2>/dev/null; then echo write-allowed; else echo write-blocked; fi",
};

if (mode === "raw-nested") {
  const policy = { ...buildDefaultSandboxPolicy(workDir), harnessName: "codex" };
  const wrapped = await provider.wrapCommand(
    codex,
    ["sandbox", "-c", 'sandbox_mode="workspace-write"', "--", "sh", "-c", checks.write!],
    policy,
  );
  const result = spawnSync(wrapped.path, wrapped.args, {
    cwd: workDir,
    stdio: "inherit",
    env: { ...process.env, ...wrapped.env },
  });
  process.exit(result.status ?? 1);
}

const check = checks[mode];
if (!check) throw new Error(`unknown mode ${mode}`);
// DevIntern's codex harness emits `--sandbox <mode>` for `codex exec`, and the
// guard rewrites that pair. `codex sandbox` takes the mode as config instead,
// so a shim inside the working directory (readable in every mode) translates.
const shim = join(workDir, ".codex-sandbox-shim");
writeFileSync(
  shim,
  `#!/bin/sh\nmode=$2\nshift 3\necho "codex sandbox mode: $mode" >&2\nexec ${codex} sandbox -c "sandbox_mode=\\"$mode\\"" -- "$@"\n`,
);
chmodSync(shim, 0o755);
const sandboxMode = mode === "write" ? "workspace-write" : "read-only";
const args = ["--sandbox", sandboxMode, "--", "sh", "-c", check];
const { child, cleanup } = await spawnAgent({
  resolvedPath: shim,
  args,
  spawnOptions: { cwd: workDir, stdio: "inherit" },
  sandbox: { provider, detection: { available: true }, harnessName: "codex" },
  policy: { workingDir: workDir },
});
const code = await new Promise<number>((resolve) => child.on("close", (c) => resolve(c ?? 1)));
await cleanup();
process.exit(code);
