/**
 * `devintern auto-merge <pr-url> --no-review` gates against an offline GitHub
 * pull-request fake (`providers/fake-github-pulls.ts`), reached through the
 * fetch preload every Bun child inherits via `BUN_OPTIONS`.
 *
 * The PR's base and head SHAs come from a real local bare repository. With
 * `--no-review` no agent runs: only a PR whose changes all match `--safe-path`
 * can merge. The fake records every request, so each scenario asserts which
 * writes (merge, labels, status comment) happened, and that the product called
 * no route the fake does not know.
 *
 * Exit codes (`runAutoMergeCommand`): 0 for merged, would-merge, rejected,
 * waiting and skipped; 1 for failed; 2 for deferred.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { cliPath } from "../../helpers/fixture-workspace";
import { checkedCommand, command } from "../../helpers/process";
import { redactSecrets } from "../../helpers/tracker-forge-pr";
import { FakeGitHubPulls } from "../../providers/fake-github-pulls";
import type { FakePullRequestState } from "../../providers/fake-github-pulls";

const packageRoot = resolve(import.meta.dir, "../..");
const PRELOAD = join(packageRoot, "helpers/github-api-redirect-preload.cjs");
const BRANCH = "feature/e2e-auto-merge";
const SAFE = ["--no-review", "--safe-path", "docs/**"];
const GREEN = [{ name: "ci", status: "completed", conclusion: "success" }] as const;

const cliTest = test.skipIf(!existsSync(cliPath));

const cleanups: Array<{ label: string; run: () => void }> = [];
afterEachCleanup(() => {
  const residue: string[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      cleanup.run();
    } catch (error) {
      residue.push(`${cleanup.label}: ${(error as Error).message}`);
    }
  }
  if (residue.length > 0) console.error(`Cleanup left residue:\n${residue.join("\n")}`);
});

interface Scenario {
  github: FakeGitHubPulls;
  run(args: string[]): Promise<{ exitCode: number; output: string }>;
}

/**
 * A bare repository whose `main` is the fixture project and whose PR branch
 * changes `files`, served as PR #7 by a fresh fake with `state` overrides.
 */
async function scenario(
  files: string[],
  state: Partial<FakePullRequestState> = {},
): Promise<Scenario> {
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
    checkRuns: GREEN.map((run) => ({ ...run })),
    statuses: [],
    ...state,
  });
  cleanups.push({ label: "fake GitHub server", run: () => github.stop() });
  Object.assign(env, {
    GITHUB_TOKEN: github.token,
    BUN_OPTIONS: `--preload ${PRELOAD}`,
    E2E_GITHUB_API_URL: github.url,
    NO_PROXY: "127.0.0.1,localhost,::1",
    // `--no-review` runs no agent, so it must not need an agent CLI. Name a
    // command that is on no PATH, so a `claude` on the contributor's PATH
    // cannot hide a lookup that fails on a CI runner without one.
    AGENT_CLI_PATH: "devintern-e2e-missing-agent-cli",
  });
  return {
    github,
    async run(args) {
      const result = await command(
        [process.execPath, cliPath, "auto-merge", github.prUrl, ...args],
        root,
        env,
      );
      const output = redactSecrets(`${result.stdout}\n${result.stderr}`, [github.token]);
      return { exitCode: result.exitCode, output };
    },
  };
}

/** Every non-GET request the fake answered. */
function writes(github: FakeGitHubPulls) {
  return github.requests.filter((request) => request.method !== "GET");
}

cliTest("a safe-path-only PR with green checks merges with the requested method", async () => {
  const { github, run } = await scenario(["docs/guide.md", "docs/faq.md"]);
  const result = await run([
    ...SAFE,
    "--method",
    "rebase",
    "--merged-label",
    "e2e-merged",
    "--expected-head",
    github.pr.headSha,
  ]);

  expect(result.output).toContain("🔀 Merged: every change is inside the configured safe paths");
  expect(result.exitCode, result.output).toBe(0);
  const merges = github.writes("PUT", "/merge");
  expect(merges.map((request) => request.body)).toEqual([
    { sha: github.pr.headSha, merge_method: "rebase" },
  ]);
  expect(github.labels).toEqual(["e2e-merged"]);
  expect(github.comments.map((comment) => comment.body).join("\n")).toContain(
    "**Auto-merge: merged** (rebase)",
  );
  expect(github.unexpectedRequests).toEqual([]);
});

cliTest("defaults merge with squash and apply the auto-merged label", async () => {
  const { github, run } = await scenario(["docs/guide.md"]);
  const result = await run(SAFE);

  expect(result.output).toContain("🔀 Merged");
  expect(result.exitCode, result.output).toBe(0);
  expect(github.writes("PUT", "/merge").map((request) => request.body)).toEqual([
    { sha: github.pr.headSha, merge_method: "squash" },
  ]);
  expect(github.labels).toEqual(["auto-merged"]);
  expect(github.unexpectedRequests).toEqual([]);
});

cliTest("a built-in deny path (.github/**) blocks the merge and labels for review", async () => {
  const { github, run } = await scenario(["docs/guide.md", ".github/workflows/ci.yml"]);
  const result = await run(SAFE);

  expect(result.output).toContain(
    "🛑 Not merging: .github/workflows/ci.yml matches deny pattern .github/**",
  );
  expect(result.exitCode, result.output).toBe(0);
  expect(github.writes("PUT", "/merge")).toEqual([]);
  expect(github.merged).toBe(false);
  expect(github.labels).toEqual(["needs-human-review"]);
  expect(github.comments.map((comment) => comment.body).join("\n")).toContain(
    ".github/workflows/ci.yml",
  );
  expect(github.unexpectedRequests).toEqual([]);
});

cliTest("a --deny-path hit blocks the merge and applies --review-label", async () => {
  const { github, run } = await scenario(["docs/guide.md", "docs/secret/keys.md"]);
  const result = await run([
    ...SAFE,
    "--deny-path",
    "docs/secret/**",
    "--review-label",
    "e2e-hold",
  ]);

  expect(result.output).toContain(
    "🛑 Not merging: docs/secret/keys.md matches deny pattern docs/secret/**",
  );
  expect(result.exitCode, result.output).toBe(0);
  expect(github.writes("PUT", "/merge")).toEqual([]);
  expect(github.labels).toEqual(["e2e-hold"]);
  expect(github.unexpectedRequests).toEqual([]);
});

cliTest("--no-review-label leaves a denied PR without any label", async () => {
  const { github, run } = await scenario(["docs/guide.md", ".github/CODEOWNERS"]);
  const result = await run([...SAFE, "--no-review-label"]);

  expect(result.output).toContain("🛑 Not merging: .github/CODEOWNERS matches deny pattern");
  expect(result.exitCode, result.output).toBe(0);
  expect(github.writes("PUT", "/merge")).toEqual([]);
  expect(github.writes("POST", "/labels")).toEqual([]);
  expect(github.labels).toEqual([]);
  expect(github.unexpectedRequests).toEqual([]);
});

cliTest("a failing check run on the head (GitHub reports unstable) blocks the merge", async () => {
  const { github, run } = await scenario(["docs/guide.md"], {
    mergeableState: "unstable",
    checkRuns: [{ name: "ci", status: "completed", conclusion: "failure" }],
  });
  const result = await run(SAFE);

  expect(result.output).toContain("⏳ Not ready: Ready gate:");
  expect(result.output).toContain("ci");
  expect(result.exitCode, result.output).toBe(0);
  expect(github.writes("PUT", "/merge")).toEqual([]);
  expect(github.labels).toEqual(["needs-human-review"]);
  expect(github.comments.map((comment) => comment.body).join("\n")).toContain(
    "waiting for CI checks",
  );
  expect(github.unexpectedRequests).toEqual([]);
});

cliTest("a failure commit status blocks the merge even when GitHub reports clean", async () => {
  const { github, run } = await scenario(["docs/guide.md"], {
    statuses: [{ context: "legacy-ci", state: "failure" }],
  });
  const result = await run(SAFE);

  expect(result.output).toContain("⏳ Not ready: Ready gate:");
  expect(result.output).toContain("legacy-ci");
  expect(result.exitCode, result.output).toBe(0);
  expect(github.writes("PUT", "/merge")).toEqual([]);
  expect(github.unexpectedRequests).toEqual([]);
});

cliTest("a pending check blocks the merge without the review label", async () => {
  const { github, run } = await scenario(["docs/guide.md"], {
    checkRuns: [{ name: "ci", status: "in_progress" }],
  });
  const result = await run(SAFE);

  expect(result.output).toContain("⏳ Not ready: Ready gate:");
  expect(result.exitCode, result.output).toBe(0);
  expect(github.writes("PUT", "/merge")).toEqual([]);
  // Pending checks usually resolve on their own: a comment, but no call for a human.
  expect(github.writes("POST", "/labels")).toEqual([]);
  expect(github.comments.map((comment) => comment.body).join("\n")).toContain(
    "waiting for CI checks",
  );
  expect(github.unexpectedRequests).toEqual([]);
});

cliTest("a code PR outside the safe paths never merges with --no-review", async () => {
  const { github, run } = await scenario(["docs/guide.md", "src/index.js"]);
  const result = await run(SAFE);

  expect(result.output).toContain("🛑 Not merging:");
  expect(result.output).toContain("src/index.js");
  expect(result.output).toContain("agent review is disabled");
  expect(result.exitCode, result.output).toBe(0);
  expect(github.writes("PUT", "/merge")).toEqual([]);
  expect(github.labels).toEqual(["needs-human-review"]);
  expect(github.unexpectedRequests).toEqual([]);
});

cliTest("--dry-run evaluates every gate but writes nothing", async () => {
  const { github, run } = await scenario(["docs/guide.md"]);
  const result = await run([...SAFE, "--dry-run"]);

  expect(result.output).toContain(
    "✅ Would merge: every change is inside the configured safe paths",
  );
  expect(result.exitCode, result.output).toBe(0);
  expect(writes(github)).toEqual([]);
  // Every gate was read: PR, reviews, files, check runs and statuses.
  const reads = github.requests.map((request) => request.path);
  expect(reads).toContain(`/repos/${github.slug}/pulls/${github.number}/files`);
  expect(reads).toContain(`/repos/${github.slug}/commits/${github.pr.headSha}/check-runs`);
  expect(reads).toContain(`/repos/${github.slug}/commits/${github.pr.headSha}/status`);
  expect(github.unexpectedRequests).toEqual([]);
});

cliTest("a stale --expected-head refuses without merging or writing", async () => {
  const { github, run } = await scenario(["docs/guide.md"]);
  const result = await run([...SAFE, "--expected-head", github.pr.baseSha]);

  expect(result.output).toContain("⏳ Not ready: PR head moved since it was checked");
  expect(result.exitCode, result.output).toBe(0);
  expect(writes(github)).toEqual([]);
  expect(github.unexpectedRequests).toEqual([]);
});
