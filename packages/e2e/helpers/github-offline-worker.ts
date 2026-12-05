/**
 * Offline `devintern worker` against a loopback GitHub, for the worker's own
 * PR follow-up loops (review polling, the auto-merge watcher).
 *
 * The worker's repository remote is `https://github.com/e2e-org/fixture.git`.
 * A logging `git` wrapper (`installGitlabGitRewrite`, host-agnostic) maps that
 * URL onto the fixture's local bare repository, so fetch and push stay local,
 * and `FakeGitHubWorkerPulls` answers `https://api.github.com` through the
 * fetch preload every Bun child inherits via `BUN_OPTIONS`. No request leaves
 * the machine.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FakeGitHubWorkerPulls } from "../providers/fake-github-worker-pulls";
import { installGitlabGitRewrite } from "./gitlab-worker-follow-up";
import { WorkerFixture } from "./worker";

const PRELOAD = join(resolve(import.meta.dir, ".."), "helpers/github-api-redirect-preload.cjs");

export interface GitHubOfflineWorkerOptions {
  /** `[workspace]` auto-merge keys, as TOML lines, e.g. `auto_merge = true`. */
  autoMergeToml?: string[];
  /** Extra worker environment (for example `WORKER_AUTO_MERGE_QUIET_SECONDS`). */
  env?: Record<string, string>;
}

export class GitHubOfflineWorker {
  readonly worker: WorkerFixture;
  github!: FakeGitHubWorkerPulls;
  /** Log of every `git` argv the worker ran. */
  gitLog = "";

  constructor(private readonly options: GitHubOfflineWorkerOptions = {}) {
    this.worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-github-offline-worker-",
      workspaceTomlExtra: "poll_interval = 1",
    });
  }

  /** Seed the repository, start the fake, and rewrite the workspace onto it. */
  async setup(): Promise<void> {
    const { worker } = this;
    await worker.prepare();
    this.github = new FakeGitHubWorkerPulls(worker.remote, worker.baseBranch);
    const url = `https://github.com/${this.github.slug}.git`;
    const tomlPath = join(worker.workspaceDir, "workspace.toml");
    let toml = readFileSync(tomlPath, "utf8").replace(
      `remote = "${worker.remote}"`,
      `remote = "${url}"`,
    );
    if (this.options.autoMergeToml) {
      toml = toml.replace(
        "[workspace]\n",
        `[workspace]\n${this.options.autoMergeToml.join("\n")}\n`,
      );
    }
    writeFileSync(tomlPath, toml);
    this.gitLog = installGitlabGitRewrite(worker, Bun.which("git") ?? "git", url);
    Object.assign(worker.env, {
      GITHUB_TOKEN: this.github.token,
      BUN_OPTIONS: `--preload ${PRELOAD}`,
      E2E_GITHUB_API_URL: this.github.url,
      NO_PROXY: "127.0.0.1,localhost,::1",
      ...this.options.env,
    });
  }

  /** SHA of a branch on the local bare remote, or undefined when absent. */
  remoteSha(branch: string): string | undefined {
    const result = Bun.spawnSync([
      "git",
      `--git-dir=${this.worker.remote}`,
      "rev-parse",
      `refs/heads/${branch}`,
    ]);
    return result.exitCode === 0 ? result.stdout.toString().trim() : undefined;
  }

  /** Wait for `branch` on the remote to move past `previousSha`. */
  waitForBranchHead(branch: string, previousSha: string | undefined, timeoutMs = 60_000) {
    return this.worker.waitFor(
      `${branch} to move past ${previousSha}`,
      () => {
        const sha = this.remoteSha(branch);
        return sha && sha !== previousSha ? sha : undefined;
      },
      timeoutMs,
    );
  }

  /** `git` argv lines the worker ran, from line `from` on. */
  gitLines(from = 0): string[] {
    return readFileSync(this.gitLog, "utf8").split("\n").filter(Boolean).slice(from);
  }

  /** Stop the daemon, the fake, and remove the temporary directories. */
  async dispose(): Promise<void> {
    const errors: unknown[] = [];
    try {
      await this.worker.dispose();
    } catch (error) {
      errors.push(error);
    }
    try {
      this.github?.stop();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) throw new AggregateError(errors, "GitHub offline worker cleanup failed");
  }
}
