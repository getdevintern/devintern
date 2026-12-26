/**
 * Orchestrator plans whose tasks open real pull requests, offline: the plan
 * fixture of `plans.ts` on a {@link GitHubOfflineWorker} with the multi-PR fake.
 *
 * The task's repository has its own token in `[repos.env]`, the only one the
 * fake GitHub accepts; the worker's own `GITHUB_TOKEN` is a different one. A
 * stub `gh` is first on `PATH`, so a real one is never started. It logs each
 * call and fails, printing the token it was given the way a careless CLI would,
 * unless the test asked for a diff (`serveDiff`).
 */

import { expect } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { FakeGitHubStackedPulls } from "../providers/fake-github-stacked-pulls";
import type { StackedFakePr } from "../providers/fake-github-stacked-pulls";
import { GitHubOfflineWorker } from "./github-offline-worker";
import type { McpStdioClient } from "./mcp-client";
import { chainPlan, withPlanClient } from "./plans";
import type { WorkerFixture } from "./worker";
import { waitForSettledRun } from "./worker-cli-state";

/** One call of the stub `gh`; token values are never logged. */
export interface GhCall {
  args: string[];
  /** The environment carried the repository's token. */
  repoToken: boolean;
  /** The environment carried the worker's token. */
  workerToken: boolean;
}

export interface GitHubPlanFixture {
  worker: WorkerFixture;
  github: FakeGitHubStackedPulls;
  client: McpStdioClient;
  /** Calls of the stub `gh`, oldest first. */
  ghCalls: () => GhCall[];
  /** Let `gh pr diff <url>` print `diff` when it has the repository's token; all else still fails. */
  serveDiff: (diff: string) => void;
  /** Wait for a task's run to succeed and return the PR it opened. */
  waitForPr: (taskKey: string) => Promise<StackedFakePr>;
  /** Fail when a token, plain or URL-encoded, is in `text` or in anything a process printed. */
  expectNoTokens: (text: string) => void;
}

const fakeToken = (label: string) => `ghp_e2e${label}${crypto.randomUUID().replaceAll("-", "")}`;

const ghDiffPath = (worker: WorkerFixture) => join(worker.root, "gh-diff.patch");

function installStubGh(worker: WorkerFixture, tokens: { repo: string; worker: string }) {
  const bin = join(worker.root, "gh-bin");
  const log = join(worker.root, "gh-calls.jsonl");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/usr/bin/env bun",
      'import { appendFileSync, existsSync } from "node:fs";',
      "const given = [process.env.GH_TOKEN, process.env.GITHUB_TOKEN];",
      `const repoToken = given.includes(${JSON.stringify(tokens.repo)});`,
      `const workerToken = given.includes(${JSON.stringify(tokens.worker)});`,
      "const call = { args: process.argv.slice(2), repoToken, workerToken };",
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(call) + "\\n");`,
      `const diff = ${JSON.stringify(ghDiffPath(worker))};`,
      'const isDiff = call.args.length === 3 && call.args.join(" ").startsWith("pr diff ");',
      "if (isDiff && repoToken && existsSync(diff)) {",
      "  await Bun.write(Bun.stdout, Bun.file(diff));",
      "  process.exit(0);",
      "}",
      'console.error(`HTTP 403: e2e refusal for token ${given.find(Boolean) ?? "(none)"}`);',
      "process.exit(1);",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  worker.env.PATH = [bin, worker.env.PATH].join(delimiter);
  return (): GhCall[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as GhCall)
      : [];
}

/**
 * `chainPlan` whose tasks each add their own file, so both open a PR with a
 * commit. Without `dependencyMode`, `b` uses GitHub's default (stacked).
 */
export function chainPrPlan(repo: string, title: string, dependencyMode?: "merged") {
  const plan = chainPlan(repo, title, "");
  return {
    ...plan,
    tasks: plan.tasks.map((task) => ({
      ...task,
      brief: `${task.brief}\nE2ESTACKFILE${task.localId === "a" ? "ALPHA" : "BRAVO"}\n`,
      ...(task.localId === "b" && dependencyMode ? { dependencyMode } : {}),
    })),
  };
}

/** Run `fn` with a prepared GitHub workspace and a connected MCP server; the worker is not started. */
export async function withGitHubPlanFixture(
  options: { workspaceTomlTables?: string },
  fn: (fixture: GitHubPlanFixture) => Promise<void>,
): Promise<void> {
  const tokens = { repo: fakeToken("repo"), worker: fakeToken("worker") };
  const secrets = Object.values(tokens).flatMap((token) => [token, encodeURIComponent(token)]);
  const offline = new GitHubOfflineWorker({
    ...options,
    createFake: (bare, base) => new FakeGitHubStackedPulls(bare, base),
    env: { GITHUB_TOKEN: tokens.worker, WORKER_STACKED_PRS_INTERVAL_SECONDS: "5" },
  });
  const { worker } = offline;
  let ghCalls: () => GhCall[] = () => [];
  await withPlanClient(
    {
      worker,
      prepare: async () => {
        await offline.setup();
        offline.github.token = tokens.repo;
        // `[[repos]]` is the last table of the generated config.
        appendFileSync(
          join(worker.workspaceDir, "workspace.toml"),
          `\n[repos.env]\nGITHUB_TOKEN = "${tokens.repo}"\n`,
        );
        // Supervisor and review turns must never reach an installed Claude Code.
        worker.env.CLAUDE_CLI_PATH = worker.env.AGENT_CLI_PATH!;
        ghCalls = installStubGh(worker, tokens);
      },
      dispose: () => offline.dispose(),
      redact: (text) => secrets.reduce((out, secret) => out.replaceAll(secret, "[redacted]"), text),
    },
    async (client) => {
      const github = offline.github as FakeGitHubStackedPulls;
      await fn({
        worker,
        github,
        client,
        ghCalls: () => ghCalls(),
        serveDiff: (diff) => writeFileSync(ghDiffPath(worker), diff),
        waitForPr: async (taskKey) => {
          const [run] = await waitForSettledRun(worker, taskKey, 1, 120_000);
          expect(run!.status).toBe("succeeded");
          return await worker.waitFor(`PR for ${taskKey}`, () =>
            github.prForHead(`feature/${taskKey}`),
          );
        },
        expectNoTokens: (text) => {
          const output = [text, worker.logs, client.stderr, ...client.stdoutLines].join("\n");
          // Compare booleans: a failed `not.toContain` would print the token.
          expect(secrets.some((secret) => output.includes(secret))).toBe(false);
        },
      });
    },
  );
}
