/**
 * The explanation a CI-fix agent gives for making no change: how it is cleaned,
 * stored with the run by the real `address-review` flow, and read back.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { execSync } from "child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { cleanAgentExplanation, quoteExplanation } from "../src/lib/review/agent-text";
import { latestNoChangeExplanation } from "../src/lib/review/ci-fix-explanation";
import { resetRunRecorder, RunStore } from "../src/lib/state/run-recorder";
import { Utils } from "../src/lib/utils";
import { renderRunDetail } from "../src/lib/worker/dashboard-read-render";
import { gitLabCiExplanationReader } from "../src/lib/workspace/gitlab-fleet-events";
import type { AgentPr } from "../src/lib/state/worker-state";

const realFactory = { ...(await import("../src/lib/code-host/review-provider-factory")) };
const BRANCH = "feature/dev-1";
const HEAD = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";

mock.module("../src/lib/code-host/review-provider-factory", () => ({
  createReviewAdapter: async () => ({
    change: { title: "PR", state: "open", head: { ref: BRANCH, sha: HEAD } },
    gitAuthor: undefined,
    beforePush: async () => {},
  }),
}));

const { addressReview } = await import("../src/lib/review/address");

afterAll(() => {
  mock.module("../src/lib/code-host/review-provider-factory", () => ({ ...realFactory }));
});

describe("cleanAgentExplanation", () => {
  test("strips ANSI codes and control characters and redacts secrets", () => {
    const cleaned = cleanAgentExplanation(
      "\x1b[31mA 5s timeout\x1b[0m\x07\nGITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    );
    expect(cleaned).toBe("A 5s timeout\nGITHUB_TOKEN=[redacted]");
  });

  test("neutralizes mentions and HTML comments", () => {
    const cleaned = cleanAgentExplanation("ask @octocat <!-- devintern:dashboard-feedback:1 -->")!;
    expect(cleaned).not.toContain("@octocat");
    expect(cleaned).not.toContain("<!--");
    expect(cleaned).toContain("octocat");
  });

  test("truncates long text", () => {
    const cleaned = cleanAgentExplanation("x".repeat(5_000))!;
    expect(cleaned).toHaveLength(1_501);
    expect(cleaned.startsWith("…")).toBe(true);
  });

  test("keeps the conclusion of a long answer, cut at a line boundary", () => {
    const cleaned = cleanAgentExplanation(
      `${"Looking at the logs first.\n".repeat(100)}Next step: re-run the job.`,
    )!;
    expect(cleaned.startsWith("…Looking at the logs first.\n")).toBe(true);
    expect(cleaned.endsWith("Next step: re-run the job.")).toBe(true);
  });

  test("keeps only the marked final block when there is one", () => {
    const cleaned = cleanAgentExplanation(
      [
        "Reading the logs.",
        "<!-- devintern:summary:start -->",
        "Flaky timeout; ask @octocat to re-run the job.",
        "<!-- devintern:summary:end -->",
        "Done.",
      ].join("\n"),
    );
    expect(cleaned).toBe("Flaky timeout; ask @\u200boctocat to re-run the job.");
  });

  test("is undefined for an empty answer", () => {
    expect(cleanAgentExplanation(" \n\x1b[0m ")).toBeUndefined();
  });

  test("quotes every line, so Markdown stays inside the blockquote", () => {
    const quoted = quoteExplanation(cleanAgentExplanation("# Title\r\n\r\n```\rcode\n- item")!);
    expect(quoted).toBe("> # Title\n>\n> ```\n> code\n> - item");
  });
});

describe("a CI fix that makes no change", () => {
  const savedEnv = { ...process.env };
  const spies: { mockRestore: () => void }[] = [];
  let dir: string;
  let store: RunStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-fix-explanation-"));
    const work = join(dir, "work");
    const git = (command: string, cwd = work) => execSync(`git ${command}`, { cwd, stdio: "pipe" });
    git(`init --bare -b ${BRANCH} remote.git`, dir);
    git("clone remote.git work", dir);
    git(`checkout -b ${BRANCH}`);
    git("-c user.name=T -c user.email=t@t.co -c commit.gpgsign=false commit --allow-empty -m init");
    git(`push -u origin ${BRANCH}`);

    const agent = join(dir, "agent");
    writeFileSync(
      agent,
      [
        "#!/bin/sh",
        "echo 'The copy-workspace test timed out. Re-run the job, @dev.'",
        "echo 'PROMPT ECHO on stderr' >&2",
        "",
      ].join("\n"),
    );
    chmodSync(agent, 0o755);
    writeFileSync(
      join(dir, "feedback.json"),
      JSON.stringify({
        repository: "acme/widgets",
        prNumber: 7,
        headSha: HEAD,
        failures: [{ name: "CI", conclusion: "failure" }],
        logs: null,
      }),
    );

    Object.assign(process.env, {
      AGENT_HARNESS: "claude-code",
      AGENT_CLI_PATH: agent,
      AGENT_SANDBOX: "none",
      DEVINTERN_OUTPUT_DIR: join(dir, "out"),
      GITHUB_TOKEN: "test-token",
      WEBHOOK_QUEUE_DB: join(dir, "queue.db"),
    });
    resetRunRecorder();
    spies.push(
      spyOn(Utils, "isGitRepository").mockResolvedValue(true),
      spyOn(Utils, "prepareReviewWorktree").mockImplementation(async () => ({
        success: true,
        path: work,
      })),
    );
    store = new RunStore(join(dir, "queue.db"));
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    store.close();
    resetRunRecorder();
    for (const key of [
      "AGENT_HARNESS",
      "AGENT_CLI_PATH",
      "AGENT_SANDBOX",
      "DEVINTERN_OUTPUT_DIR",
      "GITHUB_TOKEN",
      "WEBHOOK_QUEUE_DB",
    ]) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("stores the agent's answer with the run and keeps the outcome reason", async () => {
    await expect(
      addressReview("https://github.com/acme/widgets/pull/7", {
        ciFeedbackPath: join(dir, "feedback.json"),
      }),
    ).rejects.toThrow("CI fix agent made no changes");

    const run = store.listRuns({ origin: "ci_fix" })[0]!;
    expect(run.outcomeReason).toBe("CI fix agent made no changes");

    const explanation = latestNoChangeExplanation(store, "acme/widgets", 7, HEAD)!;
    expect(explanation).toBe("The copy-workspace test timed out. Re-run the job, @\u200bdev.");

    const shown = renderRunDetail({
      run,
      stages: store.listStages(run.id),
      retry: { eligible: false, audit: [] },
      harnessLogs: [],
      artifacts: [],
    });
    expect(shown).toContain("The copy-workspace test timed out.");
    expect(shown).not.toContain("PROMPT ECHO");
  });
});

describe("latestNoChangeExplanation", () => {
  let dir: string;
  let store: RunStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-fix-lookup-"));
    store = new RunStore(join(dir, "queue.db"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function addRun(repo: string, explanation?: { sha: string; report: string }): void {
    const id = store.createRun({ origin: "ci_fix", repo, prNumber: 7 });
    if (explanation) {
      const detail = { noChangeHeadSha: explanation.sha, report: explanation.report };
      store.addStage(id, "implementation", "skipped", "explained", JSON.stringify(detail));
    }
    store.finishRun(id, "failed", "CI fix agent made no changes");
  }

  test("takes the latest explanation for this PR and head only", () => {
    addRun("acme/widgets", { sha: "head-1", report: "first" });
    addRun("acme/widgets", { sha: "head-1", report: "second" });
    addRun("acme/widgets", { sha: "head-0", report: "older head" });
    addRun("acme/widgets");
    addRun("acme/other", { sha: "head-1", report: "other repo" });

    expect(latestNoChangeExplanation(store, "acme/widgets", 7, "head-1")).toBe("second");
    expect(latestNoChangeExplanation(store, "acme/widgets", 7, "head-2")).toBeUndefined();
    expect(latestNoChangeExplanation(store, "acme/widgets", 8, "head-1")).toBeUndefined();
  });

  test("GitLab looks runs up by project path, not by the watcher key", () => {
    addRun("group/project", { sha: "head-1", report: "from GitLab" });
    const key = "https://gitlab.example.com:group/project";
    const read = gitLabCiExplanationReader(store, (rowKey, number) =>
      rowKey === key && number === 7 ? ({ projectPath: "group/project" } as AgentPr) : undefined,
    );

    expect(read(key, 7, "head-1")).toBe("from GitLab");
  });
});
