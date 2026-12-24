/**
 * Offline one-shot CLI scenario for GitHub Issues as the tracker.
 *
 * `FakeGitHubIssues` answers `https://api.github.com` through the fetch preload
 * every Bun child inherits via `BUN_OPTIONS`. The checkout's `origin` is the
 * fake repository's GitHub URL, rewritten onto a local bare repository with a
 * git `insteadOf`, so branch push and PR creation run without the network.
 */

import { expect } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeGitHubIssues } from "../providers/fake-github-issues";
import { FixtureWorkspace } from "./fixture-workspace";
import { gitRewriteEnv } from "./gitlab-webhook-scenario";
import { checkedCommand } from "./process";
import type { CommandResult } from "./process";
import { buildTrackerSettings, TRACKER_STATUS_LABELS } from "./tracker-scenario";
import type { TrackerStatusSettings } from "./tracker-scenario";

const PRELOAD = join(import.meta.dir, "github-api-redirect-preload.cjs");

/** Repository labels and `GITHUB_STATUS_LABELS`, as the live suite configures them. */
export const STATUS = TRACKER_STATUS_LABELS;

export class GitHubIssuesScenario {
  readonly run = new FixtureWorkspace();
  readonly github: FakeGitHubIssues;
  private readonly outputs: string[] = [];

  constructor(labels: string[] = []) {
    this.github = new FakeGitHubIssues([...Object.values(STATUS), ...labels]);
  }

  async setup(statuses: Required<TrackerStatusSettings>): Promise<void> {
    const { run, github } = this;
    const remote = join(run.root, "remote.git");
    await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
    await run.prepare(remote, "test-token", {
      TASK_TRACKER: "github",
      GITHUB_REPO: github.slug,
      GITHUB_TOKEN: github.token,
      GITHUB_STATUS_LABELS: Object.values(STATUS).join(","),
      E2E_GITHUB_API_URL: github.url,
      BUN_OPTIONS: `--preload ${PRELOAD}`,
      NO_PROXY: "127.0.0.1,localhost,::1",
    });
    const url = `https://github.com/${github.slug}.git`;
    await run.git("remote", "set-url", "origin", url);
    const gitBin = Bun.which("git");
    if (!gitBin) throw new Error("git is required for the GitHub Issues fixture");
    Object.assign(run.env, gitRewriteEnv(run.root, gitBin, remote, url, run.env.PATH ?? ""));
    mkdirSync(join(run.cwd, ".devintern-code"), { recursive: true });
    writeFileSync(
      join(run.cwd, ".devintern-code", "settings.json"),
      JSON.stringify(buildTrackerSettings("github", github.slug, statuses)),
    );
  }

  /** Run the built CLI with tracker comments and transitions enabled. */
  async cli(options: Parameters<FixtureWorkspace["runTask"]>[0]): Promise<CommandResult> {
    const result = await this.run.runTask({ skipComments: false, ...options });
    this.outputs.push(`${result.stdout}\n${result.stderr}`);
    return result;
  }

  /** No unimplemented route was called, and the token reached no output or file. */
  assertContained(): void {
    expect(this.github.unexpectedRequests).toEqual([]);
    expect(this.github.requests.filter((request) => request.status === 401)).toEqual([]);
    const forms = [this.github.token, encodeURIComponent(this.github.token)];
    const leaks = (text: string) => forms.some((form) => text.includes(form));
    // Booleans only, so a failure never prints the token.
    expect(this.outputs.some(leaks)).toBe(false);
    const leaked = readdirSync(this.run.root, { recursive: true, encoding: "utf8" }).filter(
      (entry) => {
        const path = join(this.run.root, entry);
        return (
          statSync(path, { throwIfNoEntry: false })?.isFile() && leaks(readFileSync(path, "latin1"))
        );
      },
    );
    expect(leaked).toEqual([]);
  }

  dispose(): void {
    try {
      this.github.stop();
    } finally {
      this.run.dispose();
    }
  }
}
