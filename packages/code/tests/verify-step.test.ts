import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunArtifactRegistry } from "../src/lib/artifacts/registry";
import { beginShutdown, resetShutdownState } from "../src/lib/cli/shutdown-state";
import { UsageLimitError } from "@devintern/agent-harness";
import {
  buildRepairPrompt,
  describeVerificationFailure,
  verifyImplementation,
} from "../src/lib/agent/verify";
import type { VerifyDependencies } from "../src/lib/agent/verify";
import { parseReviewFeedback } from "../src/lib/review/auto-review-loop";
import {
  UNTRUSTED_CONTENT_NOTICE,
  untrustedContentBlock,
} from "../src/lib/prompts/untrusted-content";
import type { DeliveryState } from "../src/lib/agent/run-harness-finalize";
import { DeliveryBriefing } from "../src/lib/agent/delivery-summary";
import type { FinalizeContext } from "../src/lib/agent/run-harness-git";
import { MAX_DETAIL_LENGTH, beginRun, endRun, latestRunStage } from "../src/lib/state/run-recorder";
import type { ReviewFeedback, ReviewFeedbackItem } from "../src/types/auto-review";

let outputDir: string;
const feedback: ReviewFeedback = {
  summary: "A required behavior is missing",
  approved: false,
  items: [{ priority: "high", category: "bug", issue: "Missing case", suggestion: "Handle it" }],
};

function state(verify: FinalizeContext["verify"]): DeliveryState {
  return {
    artifacts: new RunArtifactRegistry(outputDir, outputDir, join(outputDir, "artifacts.db")),
    taskContent: "Implement the feature",
    taskFile: join(outputDir, "task.md"),
    workingDir: process.cwd(),
    pipelineDir: null,
    outputDir,
    prTargetBranch: "main",
    projectSettings: null,
    enableGit: true,
    createPr: false,
    allowNoChanges: false,
    skipComments: false,
    autoReview: false,
    autoReviewIterations: 5,
    maxTurns: 500,
    warnings: [],
    results: [],
    runAgentPrompt: async () => "",
    getDiff: () => "",
    parseReviewFeedback: () => feedback,
    filterByPriority: (items) => items,
    context: {
      verify,
      taskFile: join(outputDir, "task.md"),
      taskContent: "Implement the feature",
      prTargetBranch: "main",
      harness: { name: "codex", displayName: "Codex" },
      executablePath: "/usr/bin/agent",
    } as FinalizeContext,
    helpers: {} as DeliveryState["helpers"],
    output: "implementation output",
    committed: true,
    planRetry: false,
    autoReviewOutcome: null,
    hookValidated: false,
    implementationStepSeen: false,
    noChanges: false,
    briefing: new DeliveryBriefing("implementation output"),
    agentRounds: new Map(),
  };
}

function deps(verdict = feedback): VerifyDependencies {
  return {
    getDiff: () => "diff --git a/file b/file",
    runAgent: async () => "agent verdict",
    parseFeedback: () => verdict,
    filterItems: (items, severity) =>
      items.filter((item) =>
        severity === "high" ? item.priority === "high" || item.priority === "critical" : true,
      ),
    readHeadSha: () => "393ffda60123456789abcdef0123456789abcdef",
  };
}

beforeEach(() => {
  outputDir = mkdtempSync(join(tmpdir(), "verify-step-"));
});

afterEach(() => {
  resetShutdownState();
  rmSync(outputDir, { recursive: true, force: true });
});

describe("verifyImplementation", () => {
  test("tells the agent to end with JSON and not use ReportFindings, and flags a verdict turn", async () => {
    const prompts: string[] = [];
    const flags: Array<boolean | undefined> = [];
    await verifyImplementation(state({}), {
      ...deps({ ...feedback, approved: true, items: [] }),
      runAgent: async (prompt, _w, _h, _e, options) => {
        prompts.push(prompt);
        flags.push(options?.verdict);
        return "ok";
      },
    });
    expect(prompts[0]).toContain("final text of your response");
    expect(prompts[0]).toContain("ReportFindings");
    expect(flags).toEqual([true]);
  });

  test.each([
    ["default", {}],
    ["custom", { prompt: "Check the acceptance criteria." }],
  ])("keeps delivery-only requirements from blocking with %s instructions", async (_, config) => {
    let sent = "";
    await verifyImplementation(state(config), {
      ...deps({ ...feedback, approved: true, items: [] }),
      runAgent: async (prompt) => {
        sent = prompt;
        return "ok";
      },
    });
    expect(sent).toContain("the pull request does not exist yet and is created after verification");
    expect(sent).toContain("Requirements that can only be met on or after delivery");
    expect(sent).toContain("Do not report them as high or critical; at most report them as info");
    expect(sent).toContain("work behind such a requirement as unmet");
  });

  test("tells the repair agent not to report partial for delivery-only requirements", () => {
    const prompt = buildRepairPrompt("Implement the feature", feedback);
    expect(prompt).toContain("The pull request is created after verification");
    expect(prompt).toContain("do not report the task as partial or blocked because of them");
  });

  test("asks only for the JSON verdict when the first reply has none", async () => {
    const prompts: string[] = [];
    const verdict = { ...feedback, approved: true, items: [] };
    const run = state({});
    const result = await verifyImplementation(run, {
      ...deps(verdict),
      runAgent: async (prompt) => {
        prompts.push(prompt);
        return prompts.length === 1 ? "I reviewed the diff, all good." : '{"approved":true}';
      },
      parseFeedback: (output) => {
        if (!output.includes("{")) throw new Error("no JSON");
        return verdict;
      },
    });
    expect(result).toBeUndefined();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("did not contain the required JSON verdict");
    expect(prompts[1]).not.toContain("## Implementation diff");
  });

  test("passes when the verdict has no blocking findings", async () => {
    const run = state({});
    const verdict = { ...feedback, approved: true, items: [] };

    expect(await verifyImplementation(run, deps(verdict))).toBeUndefined();
    expect(run.pendingFeedback).toBeUndefined();
  });

  test("records the commit SHA the verification reviewed", async () => {
    const sha = "393ffda60123456789abcdef0123456789abcdef";
    const run = state({});
    beginRun({ origin: "task", taskKey: "PROJ-VERIFY-SHA" });
    try {
      await verifyImplementation(run, {
        ...deps({ ...feedback, approved: true, items: [] }),
        readHeadSha: () => sha,
      });
      const stage = latestRunStage("verify");
      expect(stage?.detail).toBeDefined();
      expect(JSON.parse(stage!.detail!)).toMatchObject({ approved: true, commitSha: sha });
    } finally {
      endRun("succeeded", "test cleanup");
    }
  });

  test("keeps a verbose verdict's detail parseable and records the reviewed commit", async () => {
    // The recorder cuts detail past MAX_DETAIL_LENGTH mid-JSON. A verdict with
    // hundreds of findings used to lose the reviewed SHA and every finding:
    // JSON.parse failed, so the delivery drift note and the dashboard showed
    // nothing for exactly the runs with the most findings.
    const sha = "393ffda60123456789abcdef0123456789abcdef";
    const many: ReviewFeedbackItem[] = Array.from({ length: 250 }, (_, i) => ({
      priority: "high",
      category: "bug",
      file: `src/file-${i}.ts`,
      issue: `Finding ${i}: ${"an overlong explanation ".repeat(8)}`,
      suggestion: "Fix it.",
    }));
    const run = state({ onFail: "warn" });
    beginRun({ origin: "task", taskKey: "PROJ-VERIFY-VERBOSE" });
    try {
      const result = await verifyImplementation(run, {
        ...deps({ summary: "Many findings", approved: false, items: many }),
        readHeadSha: () => sha,
      });
      expect(result).toMatchObject({ kind: "warn" });

      const stage = latestRunStage("verify");
      expect(stage?.detail).toBeDefined();
      expect(stage!.detail!.length).toBeLessThanOrEqual(MAX_DETAIL_LENGTH);
      const detail = JSON.parse(stage!.detail!) as {
        approved: boolean;
        commitSha?: string;
        blocking: number;
        total: number;
        items: unknown[];
      };
      expect(detail.approved).toBe(false);
      expect(detail.commitSha).toBe(sha);
      expect(detail.blocking).toBe(250);
      expect(detail.total).toBe(250);
      expect(detail.items.length).toBeGreaterThan(0);
      expect(detail.items.length).toBeLessThan(250);
    } finally {
      endRun("succeeded", "test cleanup");
    }
  });

  test("accepts an approval whose findings sit below the configured threshold", async () => {
    // `minSeverity: "high"` makes medium findings advisory. A verdict that
    // approves the work while listing them must not die in the parser, whose
    // default threshold is the auto-review loop's `medium`.
    const verdict = JSON.stringify({
      summary: "Requirements met; advisory notes remain",
      approved: true,
      items: [
        {
          priority: "medium",
          confidence: "medium",
          category: "documentation",
          file: "docs/code/configuration.md",
          issue: "The new flag is undocumented",
          suggestion: "Add a row to the flags table",
        },
      ],
    });
    const run = state({ minSeverity: "high" });
    const withRealParser: VerifyDependencies = {
      ...deps(),
      runAgent: async () => verdict,
      parseFeedback: parseReviewFeedback,
    };

    expect(await verifyImplementation(run, withRealParser)).toBeUndefined();
    expect(run.pendingFeedback).toBeUndefined();
  });

  test("resolves a contradictory approval with onFail instead of retrying", async () => {
    // The verdict is schema-valid but says approved while listing a blocking
    // finding. Retrying cannot fix a deterministic contradiction; the step
    // downgrades it to a rejection and lets onFail decide.
    const contradictory: ReviewFeedback = {
      summary: "Approved despite a known bug",
      approved: true,
      items: [{ priority: "high", category: "bug", issue: "Still broken", suggestion: "Fix it" }],
    };
    const parse = (): VerifyDependencies => ({
      ...deps(contradictory),
      runAgent: async () => JSON.stringify(contradictory),
      parseFeedback: (output, options) => {
        expect(options).toEqual({ enforceApproval: false });
        return parseReviewFeedback(output, options);
      },
    });
    const reason = describeVerificationFailure(contradictory, contradictory.items);

    expect(await verifyImplementation(state({ onFail: "warn" }), parse())).toEqual({
      kind: "warn",
      reason,
    });
    expect(await verifyImplementation(state({ onFail: "halt" }), parse())).toEqual({
      kind: "halt",
      reason,
    });
    const loopback = state({ maxIterations: 2 });
    expect(await verifyImplementation(loopback, parse())).toEqual({
      kind: "repeat",
      from: "repair",
      maxRepeats: 2,
      reason,
    });
    expect(loopback.pendingFeedback?.approved).toBe(false);
  });

  test("loops back with feedback and a bounded repair prompt", async () => {
    const run = state({ maxIterations: 2 });

    expect(await verifyImplementation(run, deps())).toEqual({
      kind: "repeat",
      from: "repair",
      maxRepeats: 2,
      reason: describeVerificationFailure(feedback, feedback.items),
    });
    expect(run.pendingFeedback).toEqual(feedback);
    expect(buildRepairPrompt(run.context.taskContent, feedback)).toContain("Missing case");
  });

  test("supports halt and warn policies", async () => {
    // The reason carries the blocking findings, not only the summary: it is
    // what the tracker comment and the dashboard show the operator.
    const reason = describeVerificationFailure(feedback, feedback.items);
    expect(reason).toContain("Verification found 1 blocking finding(s)");
    expect(reason).toContain("Missing case");

    expect(await verifyImplementation(state({ onFail: "halt" }), deps())).toEqual({
      kind: "halt",
      reason,
    });
    expect(await verifyImplementation(state({ onFail: "warn" }), deps())).toEqual({
      kind: "warn",
      reason,
    });
  });

  test("stops retrying and reports an interruption while shutting down", async () => {
    // SIGTERM kills the agent child; retrying would spawn into a dying process
    // and the shutdown handler already owns the interruption report.
    const run = state({});
    let calls = 0;
    const interrupted: VerifyDependencies = {
      ...deps(),
      runAgent: async () => {
        calls += 1;
        throw new Error("Opencode exited with code 130: ");
      },
    };

    beginShutdown();
    try {
      expect(await verifyImplementation(run, interrupted)).toEqual({
        kind: "halt",
        haltKind: "stop",
        reason: "Interrupted during verification",
      });
      expect(calls).toBe(1);
    } finally {
      resetShutdownState();
    }
  });

  test("keeps the prompt and raw answer when no verdict can be parsed", async () => {
    const run = state({});
    const failing: VerifyDependencies = {
      ...deps(),
      runAgent: async () => "the agent wrote prose instead of JSON",
      parseFeedback: () => {
        throw new Error('No valid JSON object containing "approved" found in Agent response');
      },
    };

    expect(await verifyImplementation(run, failing)).toEqual({
      kind: "halt",
      reason:
        'Verification failed twice: No valid JSON object containing "approved" found in Agent response',
    });
    expect(existsSync(join(outputDir, "verify-prompt.txt"))).toBe(true);
    expect(readFileSync(join(outputDir, "verify-output.txt"), "utf8")).toBe(
      "the agent wrote prose instead of JSON",
    );
  });

  test("warns when Git delivery is disabled", async () => {
    const run = state({});
    run.enableGit = false;
    expect(await verifyImplementation(run, deps())).toEqual({
      kind: "warn",
      reason: "verify skipped: git workflow disabled",
    });
  });

  test("labels each verify round's transcript, reusing the label on a retry", async () => {
    const current = state({ onFail: "warn" });
    const labels: Array<string | undefined> = [];
    const injected = deps();
    let calls = 0;
    injected.runAgent = async (_prompt, _cwd, _harness, _path, options) => {
      labels.push(options?.label);
      calls += 1;
      if (calls === 1) throw new Error("transient");
      return "agent verdict";
    };
    await verifyImplementation(current, injected);
    await verifyImplementation(current, injected);
    expect(labels).toEqual(["verify #1", "verify #1", "verify #2"]);
  });

  test("retries a transient verifier error once", async () => {
    const run = state({});
    let attempts = 0;
    const injected = deps({ ...feedback, items: [] });
    injected.runAgent = async () => {
      attempts++;
      if (attempts === 1) throw new Error("transient failure");
      return "verdict";
    };

    expect(await verifyImplementation(run, injected)).toBeUndefined();
    expect(attempts).toBe(2);
  });

  test("does not retry a verdict that approves unresolved blocking findings", async () => {
    // Schema-valid but contradictory: the parser accepts it, the step downgrades
    // it to a rejection, and `loopback` repairs instead of re-running the agent.
    const injected = deps({ ...feedback, approved: true });
    let attempts = 0;
    injected.runAgent = async () => {
      attempts++;
      return "verdict";
    };
    const run = state({});
    expect(await verifyImplementation(run, injected)).toEqual({
      kind: "repeat",
      from: "repair",
      maxRepeats: 3,
      reason: describeVerificationFailure(feedback, feedback.items),
    });
    expect(attempts).toBe(1);
    expect(run.pendingFeedback?.approved).toBe(false);
  });

  test("propagates usage limits without retrying", async () => {
    const injected = deps();
    let attempts = 0;
    injected.runAgent = async () => {
      attempts++;
      throw new UsageLimitError();
    };

    await expect(verifyImplementation(state({}), injected)).rejects.toThrow(UsageLimitError);
    expect(attempts).toBe(1);
  });

  test("rejects invalid bounds before invoking the agent", async () => {
    await expect(verifyImplementation(state({ maxIterations: 0 }), deps())).rejects.toThrow(
      "positive integer",
    );
  });

  test("frames the raw diff without re-framing the task prompt", async () => {
    let captured = "";
    const injected = deps({ ...feedback, approved: true, items: [] });
    injected.runAgent = async (prompt) => {
      captured = prompt;
      return "verdict";
    };

    await verifyImplementation(state({}), injected);

    expect(captured).toContain(UNTRUSTED_CONTENT_NOTICE);
    expect(captured).toContain("<!-- BEGIN UNTRUSTED EXTERNAL CONTENT: implementation diff -->");
    expect(captured).toContain("Implement the feature");
    expect(captured).not.toContain("<!-- BEGIN UNTRUSTED EXTERNAL CONTENT: task -->");
  });

  test("does not nest or neutralize an already-framed task prompt", async () => {
    const framedTask = untrustedContentBlock("Implement the feature", "task description");
    let captured = "";
    const injected = deps({ ...feedback, approved: true, items: [] });
    injected.runAgent = async (prompt) => {
      captured = prompt;
      return "verdict";
    };

    const run = state({});
    run.context.taskContent = framedTask;
    await verifyImplementation(run, injected);

    expect(captured).toContain("<!-- BEGIN UNTRUSTED EXTERNAL CONTENT: task description -->");
    expect(captured).not.toContain("[neutralized untrusted-content boundary marker]");
    expect(captured).not.toContain("<!-- BEGIN UNTRUSTED EXTERNAL CONTENT: task -->");
  });

  test("frames findings and preserves the already-framed original task", () => {
    const framedTask = untrustedContentBlock("Implement the feature", "task description");
    const prompt = buildRepairPrompt(framedTask, feedback);

    expect(prompt).toContain(UNTRUSTED_CONTENT_NOTICE);
    expect(prompt).toContain("<!-- BEGIN UNTRUSTED EXTERNAL CONTENT: verification findings -->");
    expect(prompt).toContain("<!-- BEGIN UNTRUSTED EXTERNAL CONTENT: task description -->");
    expect(prompt).not.toContain("[neutralized untrusted-content boundary marker]");
    expect(prompt).not.toContain("<!-- BEGIN UNTRUSTED EXTERNAL CONTENT: task -->");
  });

  test("default instructions request confidence and evidence", async () => {
    let captured = "";
    const injected = deps({ ...feedback, approved: true, items: [] });
    injected.runAgent = async (prompt) => {
      captured = prompt;
      return "verdict";
    };

    await verifyImplementation(state({}), injected);

    expect(captured).toContain('"confidence":"high|medium|low"');
    expect(captured).toContain('"evidence":"command run and result, file:line, or unproven"');
  });

  test("propagates evidence/confidence into the repair prompt", () => {
    const withEvidence: ReviewFeedback = {
      summary: "unproven change",
      approved: false,
      items: [
        {
          priority: "high",
          category: "bug",
          issue: "Missing case",
          suggestion: "Handle it",
          confidence: "low",
          evidence: "unproven",
        },
      ],
    };
    const prompt = buildRepairPrompt("Implement the feature", withEvidence);

    expect(prompt).toContain("Confidence: low");
    expect(prompt).toContain("Evidence: unproven");
  });
});
