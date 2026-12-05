/**
 * Offline scenario for standalone `devintern address-review` and
 * `resolve-conflicts` against a GitHub pull request.
 *
 * The built CLI runs from a seeded checkout whose `origin` is
 * `https://github.com/e2e-org/fixture.git`. A Git `insteadOf` rule maps that
 * URL onto a local bare repository, and `FakeGitHubWorkerPulls` answers
 * `https://api.github.com` through the fetch preload every Bun child inherits
 * via `BUN_OPTIONS`. The deterministic `fake-agent.ts` is the agent. No
 * request leaves the machine. The repository layout is the GitLab fixture's.
 */

import { chmodSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FakeGitHubWorkerPulls } from "../providers/fake-github-worker-pulls";
import { isolatedEnvironment } from "./environment";
import { cliPath } from "./fixture-workspace";
import {
  AGENT_BRANCH,
  BASE_BRANCH,
  gitRewriteEnv,
  seedRepository,
} from "./gitlab-webhook-scenario";
import type { ScenarioOptions } from "./gitlab-webhook-scenario";
import { checkedCommand, command } from "./process";
import type { CommandResult } from "./process";
import { ensureQueueDb } from "./webhook-server";

const packageRoot = resolve(import.meta.dir, "..");
const PRELOAD = join(packageRoot, "helpers/github-api-redirect-preload.cjs");

export class GitHubStandaloneScenario {
  root = "";
  remote = "";
  seed = "";
  invocationsPath = "";
  gitBin = "";
  github!: FakeGitHubWorkerPulls;
  env: Record<string, string> = {};

  /** Seed the repository, serve its agent branch as PR #7, and build the CLI environment. */
  async open(baseChange?: ScenarioOptions["baseChange"]): Promise<void> {
    const gitBin = Bun.which("git");
    if (!gitBin) throw new Error("git is required for the GitHub standalone fixture");
    this.gitBin = gitBin;
    this.root = mkdtempSync(join(tmpdir(), "devintern-e2e-cli-github-"));
    const baseEnv = isolatedEnvironment(this.root);
    ({ remote: this.remote, seed: this.seed } = await seedRepository(
      this.root,
      baseEnv,
      baseChange,
    ));
    this.github = new FakeGitHubWorkerPulls(this.remote, BASE_BRANCH);
    this.github.servePull(AGENT_BRANCH, BASE_BRANCH);
    const url = `https://github.com/${this.github.slug}.git`;
    await checkedCommand(["git", "remote", "set-url", "origin", url], this.seed, baseEnv);
    const agent = join(this.root, "agent.ts");
    cpSync(join(packageRoot, "helpers/fake-agent.ts"), agent);
    chmodSync(agent, 0o700);
    this.invocationsPath = join(this.root, "agent-invocations.jsonl");
    // Pre-create the run-record DB so the legacy /tmp queue is never migrated in.
    ensureQueueDb(baseEnv.WEBHOOK_QUEUE_DB);
    this.env = {
      ...baseEnv,
      ...gitRewriteEnv(this.root, gitBin, this.remote, url, baseEnv.PATH ?? ""),
      AGENT_CLI_PATH: agent,
      E2E_AGENT_INVOCATIONS: this.invocationsPath,
      GITHUB_TOKEN: this.github.token,
      BUN_OPTIONS: `--preload ${PRELOAD}`,
      E2E_GITHUB_API_URL: this.github.url,
      NO_PROXY: "127.0.0.1,localhost,::1",
      DEVINTERN_REVIEW_WORKTREE_PATH: join(this.root, "review-worktree"),
    };
  }

  /** Run the built CLI from the seeded checkout. */
  run(args: string[]): Promise<CommandResult> {
    return command([process.execPath, cliPath, ...args], this.seed, this.env, 150_000);
  }

  /** CLI output with the token (raw and URL-encoded) redacted, for failure messages. */
  output(result: CommandResult): string {
    const text = `exit ${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
    return text
      .split(this.github.token)
      .join("[redacted]")
      .split(encodeURIComponent(this.github.token))
      .join("[redacted]");
  }

  /** Stop the fake and remove the root; throw listing anything that could not be released. */
  dispose(): void {
    const leftovers: string[] = [];
    try {
      this.github?.stop();
    } catch (error) {
      leftovers.push(`fake GitHub: ${String(error)}`);
    }
    if (this.root) {
      try {
        rmSync(this.root, { recursive: true, force: true });
      } catch (error) {
        leftovers.push(`temp dir ${this.root}: ${String(error)}`);
      }
    }
    if (leftovers.length > 0)
      throw new Error(`GitHub standalone cleanup left:\n${leftovers.join("\n")}`);
  }
}
