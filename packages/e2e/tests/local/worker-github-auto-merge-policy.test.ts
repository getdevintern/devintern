/**
 * The settings that decide which of its own pull requests the worker may merge:
 * `auto_merge_review_paths`, the `custom` policy with `auto_merge_rules_file`,
 * and when a held PR is reviewed again. Fully offline.
 *
 * The worker opens PR #7 on the loopback fake and its auto-merge watcher spawns
 * the real `devintern auto-merge`. The reviewer is the deterministic agent
 * (`E2E_AGENT_MERGE_VERDICT`); its recorded prompts show what it was told. All
 * HTTP(S) that is not for the fake goes to a proxy that records and refuses it.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import { filesContaining } from "../../helpers/worker-init-trackers";

const cliTest = test.skipIf(!existsSync(cliPath));

const REVIEWER_PROMPT = "You are the last gate before a pull request is merged";
const RULES_FILE = "merge-rules.md";
const CUSTOM_POLICY = [
  'auto_merge_policy = "custom"',
  `auto_merge_rules_file = ${JSON.stringify(RULES_FILE)}`,
];

const cleanups: Array<() => Promise<void>> = [];
afterEachCleanup(async () => {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Cleanup left residue");
});

interface PolicyOptions {
  /** `[workspace]` lines next to `auto_merge = true`. */
  toml: string[];
  verdict: "safe" | "unsafe";
  /** The only file the PR changes; default `src/greeting.ts`. */
  file?: string;
  /** Initial contents of the rules file; omitted leaves it missing. */
  rules?: string;
  /** Hold every reviewer answer back until {@link openGate}. */
  gated?: boolean;
}

/** Run one task to PR #7 under the given auto-merge settings. */
async function openPr({ toml, verdict, file, rules, gated }: PolicyOptions) {
  const fixture = new GitHubOfflineWorker({
    autoMergeToml: ["auto_merge = true", ...toml],
    env: {
      WORKER_AUTO_MERGE_QUIET_SECONDS: "1",
      WORKER_RELAY_URL: "http://127.0.0.1:1",
      E2E_AGENT_MERGE_VERDICT: verdict,
      ...(file ? { E2E_AGENT_IMPLEMENT_FILE: file } : {}),
    },
  });
  cleanups.push(() => fixture.dispose());
  const proxy = await startRecordingProxy();
  cleanups.push(() => proxy.close());
  await fixture.setup();
  const { worker, github } = fixture;
  const gate = join(worker.root, "merge-review-gate");
  const promptFile = join(worker.root, "agent-prompts.txt");
  Object.assign(worker.env, proxyEnvironment(proxy.url), {
    E2E_AGENT_PROMPT_FILE: promptFile,
    ...(gated ? { E2E_AGENT_MERGE_GATE: gate } : {}),
  });
  const detail = () => fixture.detail();

  /** Replace a workspace file in one step, so the worker never reads half of it. */
  const writeWorkspaceFile = (name: string, text: string) => {
    const next = join(worker.root, `next-${name}`);
    writeFileSync(next, text);
    renameSync(next, join(worker.workspaceDir, name));
  };
  if (rules !== undefined) writeWorkspaceFile(RULES_FILE, rules);
  const { branch } = await fixture.openAgentPr();

  const reviews = () => worker.agentInvocations().filter((i) => i.mode === "merge-review").length;
  const merges = () => github.writes("PUT", "/merge").map((request) => request.body);
  return {
    fixture,
    worker,
    github,
    detail,
    reviews,
    merges,
    writeWorkspaceFile,
    openGate: () => writeFileSync(gate, ""),
    /** What each reviewer run was told, in order. */
    reviewerPrompts: () => readFileSync(promptFile, "utf8").split(REVIEWER_PROMPT).slice(1),
    /** The single status comment; throws unless there is exactly one. */
    status: () => {
      const found = github.comments.filter((c) =>
        c.body.startsWith("<!-- devintern:auto-merge-status -->"),
      );
      expect(found, detail()).toHaveLength(1);
      return found[0]!.body;
    },
    waitForStatus: (text: string) =>
      worker.waitFor(
        `a status comment with "${text}"`,
        () => github.comments.some((c) => c.body.includes(text)) || undefined,
        90_000,
      ),
    waitForReviews: (count: number) =>
      worker.waitFor(`review ${count}`, () => reviews() >= count || undefined, 90_000),
    /**
     * Let the 1 s polls read the PR well past the quiet period. Every use is
     * paired with a change that does start a review on the same worker.
     */
    watchPolls: async () => {
      const reads = () => github.writes("GET", "/pulls/7").length;
      const before = reads();
      const since = Date.now();
      await worker.waitFor(
        "further polls of the PR",
        () => (reads() >= before + 8 && Date.now() - since > 6_000) || undefined,
        60_000,
      );
    },
    /** Add a commit to the PR branch; returns the new head. */
    pushCommit: async () => {
      const head = fixture.remoteSha(branch)!;
      await checkedCommand(["git", "fetch", "origin", branch], worker.seed, worker.env);
      return fixture.commitForBase(
        "src/extra.ts",
        "export const extra = 1;\n",
        `refs/heads/${branch}`,
        head,
      );
    },
    /** One merge, pinned to the head on the remote, with the merged label. */
    expectMerged: async () => {
      await worker.waitFor(
        "the merged label",
        () => github.labels.includes("auto-merged") || undefined,
        90_000,
      );
      expect(merges(), detail()).toEqual([
        { sha: fixture.remoteSha(branch), merge_method: "squash" },
      ]);
      expect(github.labels).toEqual(["auto-merged"]);
    },
    expectHeld: () => {
      expect(merges(), detail()).toEqual([]);
      expect(github.merged).toBe(false);
      expect(github.labels, detail()).toEqual(["needs-human-review"]);
    },
    /** No unknown route, no other egress, no token in the log or on disk. */
    expectClean: () => {
      expect(github.unexpectedRequests, detail()).toEqual([]);
      expect(proxy.requests(), detail()).toEqual([]);
      for (const secret of [github.token, encodeURIComponent(github.token)]) {
        expect(worker.logs.includes(secret), "token leaked into worker output").toBe(false);
      }
      expect(filesContaining(worker.root, github.token)).toEqual([]);
      expect(worker.running, detail()).toBe(true);
    },
  };
}

// --- auto_merge_review_paths ---

const REVIEW_PATHS = [
  'auto_merge_safe_paths = ["**/*.md"]',
  'auto_merge_review_paths = ["**/AGENTS.md"]',
];

for (const verdict of ["safe", "unsafe"] as const) {
  cliTest(
    `a safe path that is also a review path is reviewed; "${verdict}" ${verdict === "safe" ? "merges" : "holds"} it`,
    async () => {
      const pr = await openPr({ toml: REVIEW_PATHS, verdict, file: "AGENTS.md", gated: true });
      await pr.waitForReviews(1);
      expect(pr.github.pr.files).toEqual(["AGENTS.md"]);
      await pr.watchPolls();
      expect(pr.merges(), "merged before the review answered").toEqual([]);
      pr.openGate();

      if (verdict === "safe") {
        await pr.expectMerged();
        expect(pr.status()).toContain("judged it safe: E2E fixture safe verdict");
      } else {
        await pr.waitForStatus("E2E fixture unsafe verdict");
        await pr.watchPolls();
        pr.expectHeld();
        expect(pr.status()).toContain("1 changed file(s) match `auto_merge_review_paths`");
        expect(pr.status()).toContain("- `AGENTS.md`");
      }
      expect(pr.reviews(), pr.detail()).toBe(1);
      const alwaysReviewed = pr
        .reviewerPrompts()[0]!
        .split("Changed paths the operator always sends to review")[1];
      expect(alwaysReviewed).toContain("- AGENTS.md");
      pr.expectClean();
    },
    180_000,
  );
}

cliTest(
  "a safe path that is no review path merges without starting the reviewer",
  async () => {
    // An unsafe verdict would hold the PR, so the merge also shows nobody asked.
    const pr = await openPr({ toml: REVIEW_PATHS, verdict: "unsafe", file: "NOTES.md" });
    await pr.expectMerged();
    expect(pr.github.pr.files).toEqual(["NOTES.md"]);
    expect(pr.status()).toContain("Every changed file is inside the workspace's safe paths.");
    expect(pr.reviews(), pr.detail()).toBe(0);
    pr.expectClean();
  },
  180_000,
);

// --- auto_merge_policy = "custom" with auto_merge_rules_file ---

cliTest(
  "custom policy: a missing, then empty rules file holds the PR unreviewed; fixing it gets it reviewed",
  async () => {
    const pr = await openPr({ toml: CUSTOM_POLICY, verdict: "safe" });
    for (const problem of ["missing", "empty"]) {
      if (problem === "empty") pr.writeWorkspaceFile(RULES_FILE, " \n");
      await pr.waitForStatus(`could not run: the rules file ${RULES_FILE} is ${problem}.`);
      await pr.watchPolls();
      expect(pr.status()).toContain(`is ${problem}.`);
      expect(pr.reviews(), pr.detail()).toBe(0);
      pr.expectHeld();
    }

    const rule = `Greeting changes are safe. Rule ${crypto.randomUUID()}.`;
    pr.writeWorkspaceFile(RULES_FILE, `${rule}\n`);
    await pr.expectMerged();
    expect(pr.reviews(), pr.detail()).toBe(1);
    expect(pr.reviewerPrompts()[0]).toContain(
      `--- BEGIN OPERATOR RULES ---\n${rule}\n--- END OPERATOR RULES ---`,
    );
    expect(pr.status()).toContain("judged it safe: E2E fixture safe verdict");
    pr.expectClean();
  },
  240_000,
);

// --- Re-checking a held pull request ---

cliTest(
  "custom policy: an unsafe verdict holds the PR; each edit of the rules starts one more review",
  async () => {
    const rules = [1, 2].map((n) => `Rule ${n}: ${crypto.randomUUID()}.`);
    const pr = await openPr({ toml: CUSTOM_POLICY, verdict: "unsafe", rules: rules[0] });
    await pr.waitForStatus("E2E fixture unsafe verdict");
    expect(pr.status()).toContain(`\`custom: ${RULES_FILE}\` policy`);
    // The same text again is no change.
    pr.writeWorkspaceFile(RULES_FILE, rules[0]!);
    await pr.watchPolls();
    expect(pr.reviews(), pr.detail()).toBe(1);
    pr.expectHeld();

    pr.writeWorkspaceFile(RULES_FILE, rules[1]!);
    await pr.waitForReviews(2);
    await pr.watchPolls();
    const prompts = pr.reviewerPrompts();
    expect(prompts, pr.detail()).toHaveLength(2);
    expect(prompts.map((prompt) => rules.map((rule) => prompt.includes(rule)))).toEqual([
      [true, false],
      [false, true],
    ]);
    pr.expectHeld();
    pr.expectClean();
  },
  240_000,
);

for (const recheckOnPush of [false, true]) {
  cliTest(
    `a held PR: a new commit ${recheckOnPush ? "starts a review with" : "starts no review without"} recheck_on_push; a policy change starts one`,
    async () => {
      const pr = await openPr({
        // The default is not written out: leaving the key unset is the case under test.
        toml: [
          'auto_merge_policy = "strict"',
          ...(recheckOnPush ? ["auto_merge_recheck_on_push = true"] : []),
        ],
        verdict: "unsafe",
      });
      await pr.waitForStatus("(`strict` policy) found: E2E fixture unsafe verdict");
      expect(pr.reviews(), pr.detail()).toBe(1);

      const head = await pr.pushCommit();
      if (recheckOnPush) await pr.waitForReviews(2);
      await pr.watchPolls();
      const afterPush = recheckOnPush ? 2 : 1;
      expect(pr.github.pr.headSha).toBe(head);
      expect(pr.reviews(), pr.detail()).toBe(afterPush);

      const toml = readFileSync(join(pr.worker.workspaceDir, "workspace.toml"), "utf8");
      pr.writeWorkspaceFile(
        "workspace.toml",
        toml.replace('auto_merge_policy = "strict"', 'auto_merge_policy = "standard"'),
      );
      await pr.waitForStatus("(`standard` policy) found: E2E fixture unsafe verdict");
      await pr.watchPolls();
      expect(pr.reviews(), pr.detail()).toBe(afterPush + 1);
      expect(pr.reviewerPrompts().at(-1)).toContain("src/extra.ts");
      expect(pr.status()).toContain(`(checked \`${head.slice(0, 7)}\`)`);
      pr.expectHeld();
      pr.expectClean();
    },
    240_000,
  );
}
