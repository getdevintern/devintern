/**
 * One-shot `devintern auto-merge` runs against `providers/fake-github-pulls.ts`,
 * reached through the fetch preload every Bun child inherits via `BUN_OPTIONS`.
 * All other HTTP(S) goes to a proxy that records and refuses it.
 *
 * A test file registers `afterEachCleanup(disposeAutoMergeScenarios)`.
 */

import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FakeGitHubPulls } from "../providers/fake-github-pulls";
import type { FakePullRequestState } from "../providers/fake-github-pulls";
import { isolatedEnvironment } from "./environment";
import { cliPath } from "./fixture-workspace";
import { githubFakeEnvironment } from "./github-fake-env";
import { checkedCommand, command } from "./process";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { redactSecrets } from "./tracker-forge-pr";
import { filesContaining } from "./worker-init-trackers";

const packageRoot = resolve(import.meta.dir, "..");
const BRANCH = "feature/e2e-auto-merge";

const cleanups: Array<{ label: string; run: () => unknown }> = [];

/** Release every scenario of the finished test; attempts each step and reports what is left. */
export async function disposeAutoMergeScenarios(): Promise<void> {
  const residue: string[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup.run();
    } catch (error) {
      residue.push(`${cleanup.label}: ${(error as Error).message}`);
    }
  }
  if (residue.length > 0) console.error(`Cleanup left residue:\n${residue.join("\n")}`);
}

interface AutoMergeRun {
  exitCode: number;
  /** stdout and stderr with the token redacted. */
  output: string;
  /** Where the token showed up in plain or URL-encoded form: `output`, or a file path. */
  tokenLeaks: string[];
}

interface AutoMergeScenario {
  github: FakeGitHubPulls;
  /** Saw every HTTP(S) request that was not for the fake. */
  proxy: RecordingProxy;
  run(args: string[]): Promise<AutoMergeRun>;
}

/**
 * A bare repository whose `main` is the fixture project and whose PR branch
 * changes `files`, served as PR #7 by a fresh fake with `state` overrides.
 */
export async function autoMergeScenario(
  files: string[],
  state: Partial<FakePullRequestState> = {},
): Promise<AutoMergeScenario> {
  const root = mkdtempSync(join(tmpdir(), "devintern-e2e-auto-merge-"));
  cleanups.push({ label: `temp dir ${root}`, run: () => rmSync(root, { recursive: true }) });
  const env = isolatedEnvironment(root);
  const git = (cwd: string, ...args: string[]) => checkedCommand(["git", ...args], cwd, env);
  const bare = join(root, "remote.git");
  const seed = join(root, "seed");
  cpSync(join(packageRoot, "fixtures/simple-project"), seed, { recursive: true });
  await git(root, "init", "-q", "--bare", bare);
  await git(seed, "init", "-q", "-b", "main");
  await git(seed, "add", "-A");
  await git(seed, "commit", "-qm", "Seed");
  const baseSha = await git(seed, "rev-parse", "HEAD");
  await git(seed, "checkout", "-qb", BRANCH);
  for (const file of files) {
    mkdirSync(dirname(join(seed, file)), { recursive: true });
    writeFileSync(join(seed, file), `changed by the PR: ${file}\n`);
  }
  await git(seed, "add", "-A");
  await git(seed, "commit", "-qm", "PR change");
  const headSha = await git(seed, "rev-parse", "HEAD");
  await git(seed, "push", "-q", bare, "main", BRANCH);

  const github = new FakeGitHubPulls({
    headSha,
    baseSha,
    headRef: BRANCH,
    baseRef: "main",
    files,
    mergeableState: "clean",
    checkRuns: [{ name: "ci", status: "completed", conclusion: "success" }],
    statuses: [],
    ...state,
  });
  cleanups.push({ label: "fake GitHub server", run: () => github.stop() });
  const proxy = await startRecordingProxy();
  cleanups.push({ label: "recording proxy", run: () => proxy.close() });
  Object.assign(env, githubFakeEnvironment(github.url), proxyEnvironment(proxy.url), {
    GITHUB_TOKEN: github.token,
    // `--no-review` runs no agent, so it must not need an agent CLI. Name a
    // command that is on no PATH, so a `claude` on the contributor's PATH
    // cannot hide a lookup that fails on a CI runner without one.
    AGENT_CLI_PATH: "devintern-e2e-missing-agent-cli",
  });
  return {
    github,
    proxy,
    async run(args) {
      const result = await command(
        [process.execPath, cliPath, "auto-merge", github.prUrl, ...args],
        root,
        env,
      );
      const raw = `${result.stdout}\n${result.stderr}`;
      const output = redactSecrets(raw, [github.token]);
      const tokenLeaks = filesContaining(root, github.token);
      if (output !== raw) tokenLeaks.push("output");
      return { exitCode: result.exitCode, output, tokenLeaks };
    },
  };
}
