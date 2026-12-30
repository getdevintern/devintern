/**
 * A PR's own test failure while the base branch is red, fully offline.
 *
 * The base branch fails its CI with a Jest or a `go test` log. One agent PR
 * fails with that failure and something of its own, so it must be repaired at
 * once. The other fails with only the base's failure and must be held.
 *
 * The logs are modeled on real tool and GitHub Actions output, not captured
 * from it: a format change in Jest, Go or Actions is not detected here.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { singleJson, waitForSettledRun } from "../../helpers/worker-cli-state";
import { FakeGitHubBaseCi } from "../../providers/fake-github-base-ci";

const cliTest = test.skipIf(!existsSync(cliPath));

const cleanups: Array<() => Promise<void>> = [];
afterEachCleanup(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch((error: Error) => console.error(`Cleanup failed: ${error.message}`));
  }
});

/** What varies between two CI runs of the same failure. */
interface RunNoise {
  duration: string;
  line: number;
  /** Jest's passed tests, or go's other packages that passed. */
  passed: number;
}
const BASE_RUN: RunNoise = { duration: "0.01", line: 9, passed: 3 };
const PR_RUN: RunNoise = { duration: "1.27", line: 41, passed: 8 };

/** An Actions job log: every line timestamped, the fake agent's CI marker on a plain line. */
function actionsLog(command: string, output: string[]): string {
  return [
    `##[group]Run ${command}`,
    // Not a cause line, and in every log, so it cannot tell two of them apart.
    "E2E_CI_FIX_MARKER",
    "##[endgroup]",
    ...output,
    "##[error]Process completed with exit code 1.",
  ]
    .map((line, i) => `2026-12-28T10:00:${String(i).padStart(2, "0")}.1234567Z ${line}`)
    .join("\n");
}

function jestLog(tests: string[], { duration, line, passed }: RunNoise): string {
  return actionsLog("npx jest --ci", [
    `FAIL src/math.test.js (${duration} s)`,
    ...tests.flatMap((name) => [
      `  ● math › ${name}`,
      "",
      "    expect(received).toBe(expected) // Object.is equality",
      "",
      "    Expected: 4",
      "    Received: 5",
      "",
      `      at Object.toBe (src/math.test.js:${line}:19)`,
      "",
    ]),
    "Test Suites: 1 failed, 2 passed, 3 total",
    `Tests:       ${tests.length} failed, ${passed} passed, ${tests.length + passed} total`,
    "Snapshots:   0 total",
    `Time:        ${duration} s`,
  ]);
}

function goLog(tests: string[], { duration, line, passed }: RunNoise): string {
  return actionsLog("go test ./...", [
    ...tests.flatMap((name) => [
      `--- FAIL: ${name} (${duration}s)`,
      `    math_test.go:${line}: got 5, want 4`,
    ]),
    "FAIL",
    `FAIL\texample.com/calc/math\t${duration}2s`,
    ...Array.from({ length: passed }, (_, i) => `ok  \texample.com/calc/p${i}\t${duration}4s`),
    "FAIL",
  ]);
}

const FORMATS = [
  { format: "Jest", log: jestLog, base: "adds", own: "subtracts" },
  { format: "Go", log: goLog, base: "TestAdd", own: "TestSubtract" },
];
const CASES = FORMATS.flatMap((format) => [
  // The same file or package fails in all of these; only the test names tell.
  { ...format, variant: "one more failing test", tests: [format.base, format.own] },
  // As many failures as on the base, so equal totals.
  { ...format, variant: "a different failing test", tests: [format.own] },
]);

for (const { format, log, base, variant, tests } of CASES) {
  cliTest(
    `${format}: a PR with ${variant} is repaired on a red base, one that only inherits is held`,
    async () => {
      const fixture = new GitHubOfflineWorker({
        createFake: (bare, baseBranch) => new FakeGitHubBaseCi(bare, baseBranch),
        workspaceToml: ["ci_failure_fix = true"],
      });
      cleanups.push(() => fixture.dispose());
      await fixture.setup();
      const { worker } = fixture;
      const github = fixture.github as FakeGitHubBaseCi;
      const detail = () => fixture.detail();

      const keys: string[] = [];
      let cliOutput = "";
      // Only the first PR changes the greeting, which the CI-repair agent works on.
      for (const [title, body] of [
        ["Expand the greeting", "Change the greeting to Hello, world! and run bun test."],
        ["Add alpha", "Add a file for alpha. E2ESTACKFILEALPHA"],
      ] as const) {
        const added = await worker.runAdd(["--title", title, "--body", body, "--json"]);
        cliOutput += added.stdout + added.stderr;
        expect(added.exitCode, detail()).toBe(0);
        keys.push(singleJson<{ taskKey: string }>(added).taskKey);
      }
      worker.start();
      await worker.waitForReady();
      const [own, inherited] = await Promise.all(
        keys.map(async (key) => {
          const [run] = await waitForSettledRun(worker, key, 1, 120_000);
          expect(run!.status, detail()).toBe("succeeded");
          const branch = `feature/${key}`;
          const pr = await worker.waitFor(`PR for ${key}`, () => github.prForHead(branch), 30_000);
          return { number: pr.number, branch, head: fixture.remoteSha(branch)! };
        }),
      );
      const ciRuns = () => worker.agentInvocations().filter((i) => i.mode === "ci").length;
      const polls = (sha: string, count: number) => {
        const target = github.runReads(sha) + count;
        return worker.waitFor(
          `${count} more CI polls of ${sha.slice(0, 7)}`,
          () => (github.runReads(sha) >= target ? true : undefined),
          90_000,
        );
      };
      const holdLines = () =>
        worker.logs.split("\n").filter((line) => line.includes("also fails on the base branch"));

      const redBase = fixture.remoteSha(worker.baseBranch)!;
      github.report(redBase, "failure", log([base], BASE_RUN));
      github.report(own!.head, "failure", log(tests, PR_RUN));
      github.report(inherited!.head, "failure", log([base], PR_RUN));

      const repaired = await fixture.waitForBranchHead(own!.branch, own!.head, 120_000);
      await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${own!.head} ${repaired!}`.quiet();
      github.report(repaired!, "success");
      await worker.waitFor("the hold", () => (holdLines().length > 0 ? true : undefined), 90_000);
      await Promise.all([polls(inherited!.head, 4), polls(repaired!, 2)]);

      // One hold, for the inheriting PR only.
      expect(holdLines(), detail()).toHaveLength(1);
      expect(holdLines()[0], detail()).toContain(`#${inherited!.number}:`);
      expect(ciRuns(), detail()).toBe(1);
      expect(fixture.remoteSha(own!.branch), detail()).toBe(repaired!);
      expect(fixture.remoteSha(inherited!.branch), detail()).toBe(inherited!.head);
      // The base stayed red throughout.
      expect(fixture.remoteSha(worker.baseBranch), detail()).toBe(redBase);
      expect(github.unexpectedRequests, detail()).toEqual([]);
      expect(worker.running, detail()).toBe(true);
      const output = cliOutput + worker.logs;
      expect(
        output.includes(github.token) || output.includes(encodeURIComponent(github.token)),
      ).toBe(false);
    },
    400_000,
  );
}
