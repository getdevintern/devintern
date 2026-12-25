/**
 * `devintern auto-merge <pr-url> --no-review` when GitHub withholds something:
 * check runs a fine-grained token cannot read, a required approval, and file
 * lists that are paged or cut short. Offline, against
 * `providers/fake-github-pulls.ts` with its GraphQL route opted in.
 *
 * Every PR here only changes safe paths and GitHub calls it `clean` (as it does
 * for an admin credential that may bypass branch rules), so the gate under test
 * is the only thing between the PR and a merge.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import {
  autoMergeScenario,
  disposeAutoMergeScenarios,
} from "../../helpers/github-auto-merge-scenario";
import type { FakeGitHubPulls, FakePullRequestState } from "../../providers/fake-github-pulls";

const DOCS = ["docs/guide.md"];
const SAFE = ["--no-review", "--safe-path", "docs/**"];
const APPROVAL = [...SAFE, "--require-approval"];
const MERGED = "🔀 Merged: every change is inside the configured safe paths";
const REFUSED = "Resource not accessible by personal access token";
const HIDDEN_RUN = "1 check run (names need the Checks: Read permission)";

const cliTest = test.skipIf(!existsSync(cliPath));

afterEachCleanup(disposeAutoMergeScenarios);

interface Expected {
  /** Text the output must contain. */
  says: string;
  exitCode: 0 | 1;
  merges: boolean;
}

/** Run the command on one PR and check what holds in every case. */
async function expectRun(
  files: string[],
  state: Partial<FakePullRequestState>,
  args: string[],
  expected: Expected,
): Promise<FakeGitHubPulls> {
  const { github, proxy, run } = await autoMergeScenario(files, state);
  const result = await run(args);

  expect(result.output).toContain(expected.says);
  expect(result.exitCode, result.output).toBe(expected.exitCode);
  expect(github.writes("PUT", "/merge").map((request) => request.body)).toEqual(
    expected.merges ? [{ sha: github.pr.headSha, merge_method: "squash" }] : [],
  );
  expect(github.merged).toBe(expected.merges);
  expect(github.unexpectedRequests).toEqual([]);
  expect(proxy.requests()).toEqual([]);
  expect(result.tokenLeaks).toEqual([]);
  return github;
}

/** GraphQL reads the fake answered. */
function graphqlReads(github: FakeGitHubPulls) {
  return github.writes("POST", "/graphql");
}

/** Every write to the pull request (GraphQL reads are POSTs too). */
function pullRequestWrites(github: FakeGitHubPulls) {
  return github.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql");
}

// --- Fine-grained token: check runs answer 403, GraphQL has the combined state ---

cliTest("unreadable check runs: a successful rollup merges the evaluated head", async () => {
  const github = await expectRun(
    DOCS,
    { checkRunsForbidden: true, statuses: [{ context: "legacy-ci", state: "success" }] },
    SAFE,
    { says: MERGED, exitCode: 0, merges: true },
  );
  expect(github.requests.find((r) => r.path.endsWith("/check-runs"))?.status).toBe(403);
  expect(graphqlReads(github)).toHaveLength(1);
  expect(github.labels).toEqual(["auto-merged"]);
});

cliTest("unreadable check runs: a failing rollup holds the PR for a human", async () => {
  const github = await expectRun(
    DOCS,
    {
      checkRunsForbidden: true,
      checkRuns: [{ name: "ci", status: "completed", conclusion: "failure" }],
      statuses: [{ context: "legacy-ci", state: "success" }],
    },
    SAFE,
    {
      says: `⏳ Not ready: Ready gate: CI check failed: ${HIDDEN_RUN}.`,
      exitCode: 0,
      merges: false,
    },
  );
  expect(github.labels).toEqual(["needs-human-review"]);
  expect(github.comments.map((comment) => comment.body).join("\n")).toContain(HIDDEN_RUN);
});

cliTest("unreadable check runs: a pending rollup waits without the review label", async () => {
  const github = await expectRun(
    DOCS,
    { checkRunsForbidden: true, checkRuns: [{ name: "ci", status: "in_progress" }] },
    SAFE,
    {
      says: `⏳ Not ready: Ready gate: CI checks are still pending: ${HIDDEN_RUN}.`,
      exitCode: 0,
      merges: false,
    },
  );
  expect(github.labels).toEqual([]);
  expect(github.comments).toHaveLength(1);
});

cliTest("unreadable check runs: a refused rollup is a failure, not 'no checks'", async () => {
  const github = await expectRun(DOCS, { checkRunsForbidden: true, graphqlError: REFUSED }, SAFE, {
    says: "❌ Failed: Ready gate: The CI check status for this commit could not be read: GitHub refused the CI state",
    exitCode: 1,
    merges: false,
  });
  expect(graphqlReads(github)).toHaveLength(1);
  // The worker retries a failure, so nothing is posted on the PR yet.
  expect(pullRequestWrites(github)).toEqual([]);
});

// --- --require-approval: GitHub's reviewDecision ---

cliTest("--require-approval merges an APPROVED pull request", async () => {
  const github = await expectRun(DOCS, { reviewDecision: "APPROVED" }, APPROVAL, {
    says: MERGED,
    exitCode: 0,
    merges: true,
  });
  expect(graphqlReads(github).length).toBeGreaterThan(0);
});

for (const [reviewDecision, reason] of [
  ["REVIEW_REQUIRED", "branch protection requires an approving review"],
  ["CHANGES_REQUESTED", "a reviewer requested changes (GitHub review decision)"],
] as const) {
  cliTest(`--require-approval holds a pull request on ${reviewDecision}`, async () => {
    const github = await expectRun(DOCS, { reviewDecision }, APPROVAL, {
      says: `⏳ Not ready: ${reason}`,
      exitCode: 0,
      merges: false,
    });
    expect(pullRequestWrites(github)).toEqual([]);
  });
}

cliTest("--require-approval never reads a refused review decision as 'no rule'", async () => {
  const github = await expectRun(DOCS, { reviewDecision: null, graphqlError: REFUSED }, APPROVAL, {
    says: `❌ Error: GitHub refused the review decision for #7: ${REFUSED}`,
    exitCode: 1,
    merges: false,
  });
  expect(pullRequestWrites(github)).toEqual([]);
});

// A `null` decision means the base branch requires no review: the flag then adds
// nothing, and only a reviewer's latest decisive review can hold the PR.
cliTest(
  "--require-approval without a branch rule merges once objections are resolved",
  async () => {
    const github = await expectRun(
      DOCS,
      {
        reviewDecision: null,
        reviews: [
          { state: "CHANGES_REQUESTED", user: { login: "e2e-reviewer" } },
          { state: "DISMISSED", user: { login: "e2e-reviewer" } },
          { state: "COMMENTED", user: { login: "e2e-other" } },
        ],
      },
      APPROVAL,
      { says: MERGED, exitCode: 0, merges: true },
    );
    expect(graphqlReads(github).length).toBeGreaterThan(0);
  },
);

cliTest("--require-approval without a branch rule still holds on requested changes", async () => {
  const github = await expectRun(
    DOCS,
    {
      reviewDecision: null,
      reviews: [
        { state: "CHANGES_REQUESTED", user: { login: "e2e-reviewer" } },
        { state: "COMMENTED", user: { login: "e2e-reviewer" } },
        { state: "APPROVED", user: { login: "e2e-other" } },
      ],
    },
    APPROVAL,
    { says: "⏳ Not ready: changes requested by e2e-reviewer", exitCode: 0, merges: false },
  );
  expect(pullRequestWrites(github)).toEqual([]);
});

// --- File lists longer than one page, or cut short by GitHub ---

/** `count` safe paths, in the order GitHub lists them. */
const manyDocs = (count: number) =>
  Array.from({ length: count }, (_, i) => `docs/page-${String(i).padStart(3, "0")}.md`);

/** The page parameters of each file-list request, in order. */
function filePages(github: FakeGitHubPulls): string[] {
  return github.requests.filter((r) => r.path.endsWith("/files")).map((r) => r.query);
}

const TWO_PAGES = ["?per_page=100&page=1", "?per_page=100&page=2"];

cliTest("a safe PR with more than 100 changed files is read to the end and merges", async () => {
  const github = await expectRun(manyDocs(120), {}, SAFE, {
    says: MERGED,
    exitCode: 0,
    merges: true,
  });
  expect(filePages(github)).toEqual(TWO_PAGES);
});

cliTest("a denied path that is only on page 2 of the file list blocks the merge", async () => {
  const denied = "docs/secret/keys.md";
  const files = [...manyDocs(110), denied];
  const github = await expectRun(files, {}, [...SAFE, "--deny-path", "docs/secret/**"], {
    says: `🛑 Not merging: ${denied} matches deny pattern docs/secret/**`,
    exitCode: 0,
    merges: false,
  });
  expect(filePages(github)).toEqual(TWO_PAGES);
  expect(github.labels).toEqual(["needs-human-review"]);
});

cliTest("a file list shorter than changed_files never merges and says so", async () => {
  const listed = "GitHub listed only 120 of 150 changed files";
  const github = await expectRun(manyDocs(120), { changedFiles: 150 }, SAFE, {
    says: `🛑 Not merging: ${listed}; too large to evaluate`,
    exitCode: 0,
    merges: false,
  });
  expect(filePages(github)).toEqual(TWO_PAGES);
  expect(github.labels).toEqual(["needs-human-review"]);
  expect(github.comments.map((comment) => comment.body).join("\n")).toContain(listed);
});
