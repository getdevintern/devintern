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
import { existsSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import {
  autoMergeScenario as scenario,
  disposeAutoMergeScenarios,
} from "../../helpers/github-auto-merge-scenario";
import type { FakeGitHubPulls } from "../../providers/fake-github-pulls";

const SAFE = ["--no-review", "--safe-path", "docs/**"];

const cliTest = test.skipIf(!existsSync(cliPath));

afterEachCleanup(disposeAutoMergeScenarios);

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
