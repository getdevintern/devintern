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
import { checkedCommand } from "./process";
import { installGitlabGitRewrite } from "./gitlab-worker-follow-up";
import { WorkerFixture } from "./worker";

const PRELOAD = join(resolve(import.meta.dir, ".."), "helpers/github-api-redirect-preload.cjs");

export interface GitHubOfflineWorkerOptions {
  /** `[workspace]` keys, as TOML lines, e.g. `auto_merge = true`. */
  autoMergeToml?: string[];
  /** Other `[workspace]` keys, as TOML lines, e.g. `ci_failure_fix = true`. */
  workspaceToml?: string[];
  /** Derive the PR's mergeability from the bare remote (conflict scenarios). */
  deriveMergeability?: boolean;
  /** Make the token's user a `Bot`, so the `@mention` sweep has a bot name to match. */
  botUser?: boolean;
  /** Extra worker environment (for example `WORKER_AUTO_MERGE_QUIET_SECONDS`). */
  env?: Record<string, string>;
  /** Serve the PRs from a {@link FakeGitHubWorkerPulls} subclass (several PRs, for example). */
  createFake?: (bare: string, baseBranch: string) => FakeGitHubWorkerPulls;
  /** Extra TOML tables, such as `[notifications]`. */
  workspaceTomlTables?: string;
  /** Bun runtime flags for the daemon only, on top of the GitHub redirect preload. */
  daemonBunArgs?: string[];
}

export class GitHubOfflineWorker {
  readonly worker: WorkerFixture;
  github!: FakeGitHubWorkerPulls;
  /** Log of every `git` argv the worker ran. */
  gitLog = "";

  constructor(private readonly options: GitHubOfflineWorkerOptions = {}) {
    this.worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-github-offline-worker-",
      workspaceTomlExtra: ["poll_interval = 1", options.workspaceTomlTables ?? ""].join("\n"),
      daemonBunArgs: options.daemonBunArgs,
    });
  }

  /** Seed the repository, start the fake, and rewrite the workspace onto it. */
  async setup(): Promise<void> {
    const { worker } = this;
    await worker.prepare();
    this.github =
      this.options.createFake?.(worker.remote, worker.baseBranch) ??
      new FakeGitHubWorkerPulls(worker.remote, worker.baseBranch);
    if (this.options.botUser) this.github.userType = "Bot";
    this.github.deriveMergeability = this.options.deriveMergeability ?? false;
    const url = `https://github.com/${this.github.slug}.git`;
    const tomlPath = join(worker.workspaceDir, "workspace.toml");
    let toml = readFileSync(tomlPath, "utf8").replace(
      `remote = "${worker.remote}"`,
      `remote = "${url}"`,
    );
    const keys = [...(this.options.autoMergeToml ?? []), ...(this.options.workspaceToml ?? [])];
    if (keys.length > 0) {
      toml = toml.replace("[workspace]\n", `[workspace]\n${keys.join("\n")}\n`);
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

  /**
   * Push `branch` (one commit on the base: greeting = "Hello, world!") to the
   * bare remote and serve it as PR #7 opened by `author`, a human. The fake
   * agent's review mode accepts exactly this content.
   */
  async seedHumanPr(branch: string, author = "e2e-human"): Promise<string> {
    const { worker, github } = this;
    const clone = join(worker.root, "human-clone");
    const git = (...args: string[]) => checkedCommand(["git", ...args], clone, worker.env);
    await checkedCommand(
      ["git", "clone", "--branch", worker.baseBranch, worker.remote, clone],
      worker.root,
      worker.env,
    );
    await git("checkout", "-b", branch);
    writeFileSync(join(clone, "src/greeting.ts"), 'export const greeting = "Hello, world!";\n');
    await git("commit", "-am", "Human change");
    await git("push", "origin", branch);
    github.prAuthor = author;
    github.servePull(branch, worker.baseBranch);
    return this.remoteSha(branch)!;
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

  /**
   * Commit `content` to `path` on top of `parent` (default: the base branch)
   * and push it to `ref` of the bare remote. The base branch itself does not
   * move; publish the commit with {@link setBaseTip}.
   */
  async commitForBase(
    path: string,
    content: string,
    ref: string,
    parent?: string,
  ): Promise<string> {
    const { worker } = this;
    const git = (...args: string[]) =>
      checkedCommand(
        [
          Bun.which("git") ?? "git",
          "-c",
          "user.name=E2E",
          "-c",
          "user.email=e2e@example.com",
          ...args,
        ],
        worker.seed,
        worker.env,
      );
    await git("fetch", "origin", worker.baseBranch);
    await git("reset", "--hard", parent ?? `origin/${worker.baseBranch}`);
    writeFileSync(join(worker.seed, path), content);
    await git("add", path);
    await git("commit", "-m", `Base change to ${path}`);
    await git("push", "origin", `HEAD:${ref}`);
    return (await git("rev-parse", "HEAD")).trim();
  }

  /** Move the base branch of the bare remote to `sha`. */
  setBaseTip(sha: string): void {
    const result = Bun.spawnSync([
      "git",
      `--git-dir=${this.worker.remote}`,
      "update-ref",
      `refs/heads/${this.worker.baseBranch}`,
      sha,
    ]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }

  /**
   * Make the base branch move while the worker is still pushing: a
   * `post-receive` hook in the bare remote advances it to the next of `shas`
   * after each push to `branch`, until none are left. The hook runs before the
   * push returns, so nothing races the worker. Each SHA must already be in the
   * remote and descend from the one before.
   */
  advanceBaseOnPush(branch: string, shas: string[]): void {
    const queue = join(this.worker.remote, "e2e-next-bases");
    writeFileSync(queue, shas.map((sha) => `${sha}\n`).join(""));
    writeFileSync(
      join(this.worker.remote, "hooks/post-receive"),
      [
        "#!/bin/sh",
        "while read -r old new ref; do",
        `  [ "$ref" = "refs/heads/${branch}" ] || continue`,
        "  next=$(head -n 1 e2e-next-bases)",
        '  [ -n "$next" ] || continue',
        "  sed -i.bak 1d e2e-next-bases",
        `  git update-ref refs/heads/${this.worker.baseBranch} "$next"`,
        "done",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
  }

  /** `git` argv lines the worker ran, from line `from` on. */
  gitLines(from = 0): string[] {
    return readFileSync(this.gitLog, "utf8").split("\n").filter(Boolean).slice(from);
  }

  /** Failure diagnostics (worker log tail and fake traffic) with the fake token redacted. */
  detail(): string {
    const { worker, github } = this;
    const text = `${worker.tail()}\nrequests: ${JSON.stringify(github.requests.slice(-25))}\nunexpected: ${JSON.stringify(github.unexpectedRequests)}`;
    return [github.token, encodeURIComponent(github.token)].reduce(
      (out, secret) => out.replaceAll(secret, "[redacted]"),
      text,
    );
  }

  /**
   * Run one injected task and return once the worker has opened PR #7 on
   * `feature/<key>`. Shared by the CI-repair and conflict scenarios.
   */
  async openAgentPr(): Promise<{ branch: string; detail: () => string }> {
    const { worker, github } = this;
    const detail = () => this.detail();
    const task = await worker.addTask({
      title: "Expand the greeting",
      body: "Change the greeting to Hello, world! and run bun test.",
    });
    worker.start();
    await worker.waitForReady();
    const { task: settled } = await worker.waitForSettled(task.id);
    if (settled.status !== "done") throw new Error(`task ended ${settled.status}\n${detail()}`);
    const branch = `feature/${task.task_key}`;
    if (github.created?.head !== branch) throw new Error(`no PR for ${branch}\n${detail()}`);
    return { branch, detail };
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
