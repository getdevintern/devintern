/**
 * The onboarding golden path's pickup step for GitHub Issues, fully offline.
 *
 * `tests/golden-path` proves the same thing against the live fixture
 * repository on a systemd box, which needs Docker and GitHub credentials and
 * cannot tell a product regression from GitHub being slow. This suite repeats
 * the steps a user (and that suite) takes, with the built CLI:
 *
 * 1. clone a repository whose origin is `https://github.com/<owner>/<repo>.git`
 *    (a Git `insteadOf` rule maps it to a local bare remote);
 * 2. `worker init --non-interactive --tracker github --task-query ...
 *    --repo-from-cwd --env-file ... --json`;
 * 3. the golden path's test-only workspace edits (unique base branch, 5 s
 *    poll, `[trackers.github.projects]` status labels);
 * 4. start `devintern worker` from that workspace, create a labelled issue,
 *    and let search see it a few seconds later;
 * 5. hold the next GitHub search open without an answer, a stalled
 *    connection.
 *
 * The code-v2.36.0 release gate saw a worker log its poll banner and then
 * nothing for 300 s: one tracker request that never returned holds the
 * poller, and nothing said so. Here the stalled search must fail with a log
 * line once the request deadline passes, and the worker must pick the issue
 * up on a later poll and hand it to the agent.
 * GitHub's API is a loopback fake (`providers/fake-github-issues.ts`), reached
 * through a fetch preload that every Bun child inherits via `BUN_OPTIONS`.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { cliPath } from "../../helpers/fixture-workspace";
import { checkedCommand } from "../../helpers/process";
import { freePort } from "../../helpers/webhook-server";
import type { WorkerInitReport } from "../../helpers/worker-init";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";

const packageRoot = resolve(import.meta.dir, "../..");
const PRELOAD = join(packageRoot, "helpers/github-api-redirect-preload.cjs");
const BASE = "e2e/golden-offline";
const TRIGGER_LABEL = "e2e-golden-offline";
const STATUS = { todo: "Todo", inProgress: "In Progress", pr: "In Review" };
const UNRELATED_LABEL = "unrelated";
const POLL_SECONDS = 5;
/** Search sees the issue this long after it is created (index lag). */
const INDEX_LAG_MS = 3_000;
/** The product's deadline for one GitHub API request (`GitHubClient`). */
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * The stalled search times out, then two poll intervals, plus slack. Without
 * a request deadline the worker never picks the issue up.
 */
const PICKUP_TIMEOUT_MS = REQUEST_TIMEOUT_MS + 2 * POLL_SECONDS * 1000 + 10_000;

const cleanups: Array<() => Promise<void> | void> = [];
afterEachCleanup(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Apply the golden path's "test-only workspace settings" step to workspace.toml. */
function applyGoldenPathSettings(path: string, slug: string, dashboardPort: number): void {
  let toml = readFileSync(path, "utf8");
  toml = toml
    .replace(
      /^worker_task_args = .*$/m,
      `worker_task_args = "--create-pr --skip-clarity-check --pr-target-branch ${BASE}"`,
    )
    .replace(/^poll_interval = .*$/m, `poll_interval = ${POLL_SECONDS}`);
  toml = /^default_branch = /m.test(toml)
    ? toml.replace(/^default_branch = .*$/m, `default_branch = "${BASE}"`)
    : toml.replace(/^(remote = .*)$/m, `$1\ndefault_branch = "${BASE}"`);
  // Parallel suites must not share the dashboard's default port.
  toml = toml.replace(/^port = \d+$/m, `port = ${dashboardPort}`);
  toml += [
    "",
    `[trackers.github.projects."${slug}"]`,
    `todo_status = "${STATUS.todo}"`,
    `in_progress_status = "${STATUS.inProgress}"`,
    "",
  ].join("\n");
  writeFileSync(path, toml);
}

async function readText(stream: ReadableStream<Uint8Array>, sink: { text: string }) {
  const decoder = new TextDecoder();
  for await (const chunk of stream) sink.text += decoder.decode(chunk, { stream: true });
}

async function waitFor<T>(
  label: string,
  probe: () => T | undefined,
  timeoutMs: number,
  detail: () => string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}\n${detail()}`);
    await Bun.sleep(250);
  }
}

test("a worker set up by `worker init --tracker github` picks up a labelled issue after a GitHub search stalls", async () => {
  const github = new FakeGitHubIssues([
    STATUS.todo,
    STATUS.inProgress,
    STATUS.pr,
    UNRELATED_LABEL,
    TRIGGER_LABEL,
  ]);
  cleanups.push(() => github.stop());
  const root = mkdtempSync(join(tmpdir(), "devintern-e2e-github-onboarding-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));

  // ~/.devintern is the workspace, as for a user running init by hand.
  const env: Record<string, string> = isolatedEnvironment(root);
  delete env.DEVINTERN_WORKSPACE_DIR;
  delete env.WEBHOOK_QUEUE_DB;
  const home = env.HOME!;
  const bare = join(root, "remote.git");
  const gitConfig = join(root, "gitconfig");
  writeFileSync(
    gitConfig,
    `[url "file://${bare}"]\n\tinsteadOf = https://github.com/${github.slug}.git\n`,
  );
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: gitConfig,
    BUN_OPTIONS: `--preload ${PRELOAD}`,
    E2E_GITHUB_API_URL: github.url,
    NO_PROXY: "127.0.0.1,localhost,::1",
  });

  const seed = join(root, "seed");
  cpSync(join(packageRoot, "fixtures/simple-project"), seed, { recursive: true });
  const git = (cwd: string, ...args: string[]) => checkedCommand(["git", ...args], cwd, env);
  await git(root, "init", "-q", "--bare", bare);
  await git(seed, "init", "-q", "-b", BASE);
  await git(seed, "add", "-A");
  await git(seed, "commit", "-qm", "Seed the golden path fixture");
  await git(seed, "push", "-q", bare, BASE);
  await git(bare, "symbolic-ref", "HEAD", `refs/heads/${BASE}`);

  // Like the golden-path box: the only agent CLI is a `claude` on PATH that
  // runs the deterministic fake; no AGENT_CLI_PATH and no other harness.
  const agent = join(root, "agent.ts");
  cpSync(join(packageRoot, "helpers/fake-agent.ts"), agent);
  chmodSync(agent, 0o700);
  const agentBin = join(root, "bin");
  mkdirSync(agentBin);
  symlinkSync(agent, join(agentBin, "claude"));
  // `git remote get-url` reports the insteadOf target (a file path), so the
  // host would not be detected as GitHub and no PR would be created. Hide the
  // rewrite from that one command, as on a real box with an https origin.
  const realGit = Bun.which("git", { PATH: env.PATH });
  if (!realGit) throw new Error("git not found on PATH");
  const gitWrapper = join(agentBin, "git");
  writeFileSync(
    gitWrapper,
    [
      "#!/bin/sh",
      'if [ "$1" = "remote" ] && [ "$2" = "get-url" ]; then unset GIT_CONFIG_GLOBAL; fi',
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(gitWrapper, 0o700);
  env.PATH = [agentBin, env.PATH].join(delimiter);
  const invocations = join(root, "agent-invocations.jsonl");
  const envFile = join(home, "devintern.env");
  writeFileSync(
    envFile,
    [
      `GITHUB_TOKEN=${github.token}`,
      // `git remote get-url` reports the insteadOf target, so --repo-from-cwd
      // cannot read the slug from the URL here; the golden path's real
      // https origin needs no hint.
      `GITHUB_REPO=${github.slug}`,
      `GITHUB_STATUS_LABELS=${Object.values(STATUS).join(",")}`,
      `E2E_AGENT_INVOCATIONS=${invocations}`,
      "AGENT_SANDBOX=none",
      "",
    ].join("\n"),
  );
  chmodSync(envFile, 0o600);
  const app = join(home, "app");
  await git(home, "clone", "-q", "-b", BASE, `https://github.com/${github.slug}.git`, app);

  const init = Bun.spawn(
    [
      process.execPath,
      cliPath,
      "worker",
      "init",
      "--non-interactive",
      "--tracker",
      "github",
      "--task-query",
      `is:open label:${TRIGGER_LABEL}`,
      "--repo-from-cwd",
      "--env-file",
      envFile,
      "--json",
    ],
    { cwd: app, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [initOut, initErr] = await Promise.all([
    new Response(init.stdout).text(),
    new Response(init.stderr).text(),
    init.exited,
  ]);
  const report = JSON.parse(initOut) as WorkerInitReport;
  const initDetail = `${initOut}\n${initErr}`;
  expect(report.schema, initDetail).toBe("devintern.worker-init");
  expect(report.tracker, initDetail).toBe("github");
  expect(report.taskQuery, initDetail).toBe(`is:open label:${TRIGGER_LABEL}`);
  const workspaceToml = join(home, ".devintern", "workspace.toml");
  expect(report.filesWritten, initDetail).toContain(workspaceToml);

  applyGoldenPathSettings(workspaceToml, github.slug, await freePort());

  // init's own dry-run query searched already; count only the worker's.
  const searchesBefore = github.searches(`label:${TRIGGER_LABEL}`).length;
  const output = { text: "" };
  const worker = Bun.spawn([process.execPath, cliPath, "worker"], {
    cwd: home,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(async () => {
    worker.kill("SIGTERM");
    const exited = await Promise.race([worker.exited, Bun.sleep(15_000).then(() => null)]);
    if (exited === null) worker.kill("SIGKILL");
  });
  void readText(worker.stdout, output);
  void readText(worker.stderr, output);
  const detail = () =>
    [
      `requests: ${JSON.stringify(github.requests.slice(-20))}`,
      `unexpected: ${JSON.stringify(github.unexpectedRequests)}`,
      `--- worker output ---\n${output.text.slice(-8000)}`,
    ].join("\n");

  await waitFor(
    "the GitHub poller to start",
    () => (output.text.includes(`🔎 Polling github every ${POLL_SECONDS}s`) ? true : undefined),
    30_000,
    detail,
  );
  // The first tick (no cursor) drains the backlog before the issue exists.
  await waitFor(
    "the first ready-tasks search",
    () => (github.searches(`label:${TRIGGER_LABEL}`).length > searchesBefore ? true : undefined),
    15_000,
    detail,
  );

  const issue = github.createIssue(
    "E2E golden offline Expand the greeting",
    "# Expand the greeting\n\nChange the greeting to Hello, world! and run bun test.\n",
    [TRIGGER_LABEL, UNRELATED_LABEL, STATUS.todo],
  );
  await Bun.sleep(INDEX_LAG_MS);
  github.stallNextSearch();
  github.publish(issue);
  const publishedAt = Date.now();

  await waitFor(
    `the worker to pick up #${issue}`,
    () => (output.text.includes(`📌 [poll:github] picking up ${issue}`) ? true : undefined),
    PICKUP_TIMEOUT_MS,
    detail,
  );
  expect(Date.now() - publishedAt, detail()).toBeLessThan(PICKUP_TIMEOUT_MS);
  // The stalled search failed the tick in the log instead of holding it.
  expect(output.text, detail()).toContain(
    `[poll:github] polling tick failed: GitHub API request timed out after ${REQUEST_TIMEOUT_MS / 1000}s (GET /search/issues)`,
  );
  expect(output.text, detail()).not.toContain("pickup paused");

  // The run reaches the agent: nothing between claim and launch holds it.
  const modes = await waitFor(
    "the agent to be invoked",
    () => {
      let text = "";
      try {
        text = readFileSync(invocations, "utf8").trim();
      } catch {
        return undefined;
      }
      return text
        ? text.split("\n").map((line) => (JSON.parse(line) as { mode: string }).mode)
        : undefined;
    },
    60_000,
    detail,
  );
  expect(modes, detail()).toEqual(["implement"]);
  expect(github.issueLabels(issue), detail()).toContain(STATUS.inProgress);

  // Default setup (no pr_status): the PR is recorded as actioned with an
  // informational line, not a warning, and later polls skip the issue.
  await waitFor(
    `#${issue} to be recorded as actioned`,
    () => (output.text.includes(`✅ Recorded ${issue} as actioned`) ? true : undefined),
    60_000,
    detail,
  );
  expect(output.text, detail()).toContain(`ℹ️  Recorded ${issue} as actioned`);
  expect(output.text, detail()).not.toContain("No prStatus configured");
  expect(output.text, detail()).not.toContain("⚠️  No prStatus");
  // The first entry is the PR permission probe of `worker init`.
  // Merging the PR closes the issue, and the reference makes a link comment needless.
  expect(String(github.pulls.at(-1)?.body), detail()).toContain(
    `## Why\n\nCloses #${issue}: E2E golden offline Expand the greeting`,
  );
  expect(
    github.issueComments(issue).filter(({ body }) => body.includes("linked by DevIntern")),
    detail(),
  ).toEqual([]);
  const pickups = () => output.text.split(`📌 [poll:github] picking up ${issue}`).length - 1;
  const pickupsAfterPr = pickups();
  const searchesAfterPr = github.searches(`label:${TRIGGER_LABEL}`).length;
  await waitFor(
    "two more polls after the PR",
    () =>
      github.searches(`label:${TRIGGER_LABEL}`).length >= searchesAfterPr + 2 ? true : undefined,
    60_000,
    detail,
  );
  expect(pickups(), detail()).toBe(pickupsAfterPr);
}, 240_000);
