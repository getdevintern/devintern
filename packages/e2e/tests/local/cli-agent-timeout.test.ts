/**
 * `AGENT_HARNESS_TIMEOUT_MINUTES` on a one-shot GitHub run: an agent that never
 * finishes is stopped together with the child process it started, and nothing it
 * left behind is delivered. `agent-timeout-preload.cjs` fires that one timer once
 * the agent hangs. The last test runs the same setup with an agent that finishes,
 * so "no commit, push or pull request" is a result of the timeout.
 */

import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubStandaloneScenario } from "../../helpers/github-standalone-scenario";
import { BASE_BRANCH, revParse } from "../../helpers/gitlab-webhook-scenario";
import { AGENT_TEST_TIMEOUT_MS, checkedCommand, command } from "../../helpers/process";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";

const cliTest = test.skipIf(!existsSync(cliPath));
const PRELOAD = resolve(import.meta.dir, "../../helpers/agent-timeout-preload.cjs");
const TASK_KEY = "e2e-agent-timeout";
const TASK_BRANCH = `feature/${TASK_KEY}`;
const LIMIT = "timed out after 7 minutes";
const PARTIAL = 'export const greeting = "Hello, partial";\n';

/** Edits the greeting, starts a child (on the same output streams by default), and hangs. */
const hangingAgent = (onTerm: string, child = "sh -c 'while :; do sleep 1; done'") => `#!/bin/sh
[ "$1" = auth ] && exit 0
${onTerm}
printf '%s\\n' '${PARTIAL.trim()}' > src/greeting.ts
${child} &
echo "$$ $!" > "$E2E_AGENT_TIMEOUT_WHEN.tmp"
mv "$E2E_AGENT_TIMEOUT_WHEN.tmp" "$E2E_AGENT_TIMEOUT_WHEN"
while :; do sleep 1; done
`;

let scenario: GitHubStandaloneScenario | undefined;
let proxy: RecordingProxy | undefined;
let pids: number[] = [];

/** Whether a process still runs; an exited one nobody has reaped yet does not. */
function isRunning(pid: number): boolean {
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)])
    .stdout.toString()
    .trim();
  return state !== "" && !state.startsWith("Z");
}

afterEachCleanup(async () => {
  try {
    for (const pid of pids.filter(isRunning)) process.kill(pid, "SIGKILL");
  } finally {
    pids = [];
    try {
      await proxy?.close();
    } finally {
      proxy = undefined;
      scenario?.dispose();
      scenario = undefined;
    }
  }
});

async function runWithLimit(agentScript?: string) {
  const s = (scenario = new GitHubStandaloneScenario());
  await s.open(undefined, { servePull: false });
  const egress = (proxy = await startRecordingProxy());
  if (agentScript) writeFileSync(s.env.AGENT_CLI_PATH!, agentScript);
  const task = join(s.root, `${TASK_KEY}.md`);
  writeFileSync(task, `---\nkey: ${TASK_KEY}\n---\n# Expand the greeting\n\nSay Hello, world!\n`);
  const pidFile = join(s.root, "agent-pids");
  const result = await command(
    [
      process.execPath,
      "--preload",
      PRELOAD,
      cliPath,
      task,
      "--create-pr",
      "--skip-clarity-check",
      "--skip-comments",
      "--hook-retries",
      "0",
      "--no-update",
    ],
    s.seed,
    {
      ...s.env,
      ...proxyEnvironment(egress.url),
      AGENT_HARNESS_TIMEOUT_MINUTES: "7",
      E2E_AGENT_MODE: "implement",
      E2E_AGENT_TIMEOUT_WHEN: pidFile,
    },
  ).finally(() => {
    if (existsSync(pidFile)) pids = readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
  });
  const db = new Database(s.env.WEBHOOK_QUEUE_DB, { readonly: true });
  const runs = db.query("SELECT task_key, status, pr_url, outcome_reason FROM runs").all();
  db.close();
  expect(s.github.unexpectedRequests).toEqual([]);
  expect(egress.requests()).toEqual([]);
  expect(s.leaksToken(result)).toBe(false);
  const git = (...args: string[]) => checkedCommand(["git", ...args], s.seed, s.env);
  return { s, result, runs, git, remoteBranch: await git("ls-remote", "origin", TASK_BRANCH) };
}

for (const { name, agent } of [
  { name: "that exits on SIGTERM", agent: hangingAgent("") },
  { name: "that ignores SIGTERM", agent: hangingAgent("trap '' TERM") },
  {
    name: "whose child alone ignores SIGTERM on its own output",
    agent: hangingAgent("", `sh -c 'trap "" TERM; while :; do sleep 1; done' >/dev/null 2>&1`),
  },
]) {
  cliTest(
    `a hung agent ${name} is stopped with its child at the limit and nothing is delivered`,
    async () => {
      const { s, result, runs, git, remoteBranch } = await runWithLimit(agent);
      expect(result.exitCode, s.output(result)).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(LIMIT);

      // Checked as soon as the CLI has exited: nothing is left to stop later.
      expect(pids).toHaveLength(2);
      expect(pids.filter(isRunning)).toEqual([]);

      expect(runs).toEqual([
        {
          task_key: TASK_KEY,
          status: "failed",
          pr_url: null,
          outcome_reason: expect.stringContaining(LIMIT),
        },
      ]);
      // The agent did edit the task branch; the edit was not committed or pushed.
      expect(readFileSync(join(s.seed, "src/greeting.ts"), "utf8")).toBe(PARTIAL);
      expect(await git("branch", "--show-current")).toBe(TASK_BRANCH);
      expect(await git("rev-parse", "HEAD")).toBe(revParse(s.gitBin, s.remote, BASE_BRANCH));
      expect(remoteBranch).toBe("");
      expect(s.github.writes("POST", `/repos/${s.github.slug}/pulls`)).toEqual([]);
    },
    AGENT_TEST_TIMEOUT_MS,
  );
}

cliTest(
  "the same setup delivers when the agent finishes before the limit",
  async () => {
    const { s, result, runs, remoteBranch } = await runWithLimit();
    expect(result.exitCode, s.output(result)).toBe(0);
    expect(result.stdout + result.stderr).not.toContain("timed out");
    expect(remoteBranch).toContain(TASK_BRANCH);
    expect(s.github.writes("POST", `/repos/${s.github.slug}/pulls`)).toHaveLength(1);
    expect(runs).toEqual([
      expect.objectContaining({ status: "succeeded", pr_url: s.github.prUrl }),
    ]);
  },
  AGENT_TEST_TIMEOUT_MS,
);
