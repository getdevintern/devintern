/**
 * Run `codex sandbox` (Codex's own bwrap sandbox, workspace-write) inside the
 * exact nono wrapping DevIntern uses for a codex run, to check whether the two
 * layers stack on this host. Used by the linux-sandbox workflow.
 *
 * Usage: bun packages/e2e/scripts/nono-codex-nested.ts <workdir> [workspace-write|danger-full-access]
 */
import { spawnSync } from "node:child_process";
import { buildDefaultSandboxPolicy, NonoSandboxProvider } from "@devintern/agent-harness";

const workDir = process.argv[2] ?? process.cwd();
// workspace-write: Codex's own bwrap sandbox nested in nono.
// danger-full-access: what DevIntern runs inside nono (nono is the boundary).
const mode = process.argv[3] ?? "workspace-write";
const codex = Bun.which("codex");
if (!codex) throw new Error("codex not found on PATH");
const provider = new NonoSandboxProvider();
const policy = { ...buildDefaultSandboxPolicy(workDir), workingDir: workDir, harnessName: "codex" };
const wrapped = await provider.wrapCommand(
  codex,
  [
    "sandbox",
    "-c",
    `sandbox_mode="${mode}"`,
    "--",
    "sh",
    "-c",
    "echo hi > nested && echo nested-ok",
  ],
  policy,
);
console.log(`+ ${wrapped.path} ${wrapped.args.join(" ")}`);
const result = spawnSync(wrapped.path, wrapped.args, {
  cwd: workDir,
  stdio: "inherit",
  env: { ...process.env, ...wrapped.env },
});
await wrapped.cleanup?.();
process.exit(result.status ?? 1);
