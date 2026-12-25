/**
 * Child process of verify-step.test.ts, which starts it in a temporary
 * repository: the git helpers work on the process directory, and tests may not
 * change theirs. Runs a clean verification, then a git helper whose hook fails
 * until the agent script fixes it, and prints what the PR body would claim.
 *
 * Arguments: the helper to call, the agent script, a scratch directory.
 */

import { join } from "node:path";
import { getHarness } from "@devintern/agent-harness";
import { DeliveryBriefing } from "../../src/lib/agent/delivery-summary";
import type { DeliveryState } from "../../src/lib/agent/run-harness-finalize";
import { createGitHelpers } from "../../src/lib/agent/run-harness-git";
import type { FinalizeContext } from "../../src/lib/agent/run-harness-git";
import { verifyImplementation } from "../../src/lib/agent/verify";
import { approvedPlanForPr } from "../../src/lib/agent/verify-plan";
import { runContext } from "../../src/lib/cli/context";
import { parseReviewFeedback } from "../../src/lib/review/auto-review-loop";
import { readHeadSha } from "../../src/lib/utils/git-head";

const [helper, agent, scratch] = process.argv.slice(2) as [string, string, string];
runContext.options = { verbose: false } as typeof runContext.options;
const context = {
  verify: {},
  taskFile: join(scratch, "task.md"),
  taskContent: "Implement the feature",
  prTargetBranch: "main",
  approvedPlan: { plan: "1. One\n2. Two", approvedAt: 0 },
  harness: getHarness("claude-code")!,
  executablePath: agent,
  maxTurns: 5,
  hookRetries: 1,
} as unknown as FinalizeContext;
const state = {
  context,
  enableGit: true,
  committed: true,
  briefing: new DeliveryBriefing("done"),
  agentRounds: new Map(),
  artifacts: { addFile: async () => undefined },
} as unknown as DeliveryState;

const plan = [1, 2].map((step) => ({ step, status: "followed", declared: false, difference: "" }));
await verifyImplementation(state, {
  getDiff: () => "diff",
  runAgent: async () => JSON.stringify({ summary: "ok", approved: true, items: [], plan }),
  parseFeedback: (output) => parseReviewFeedback(output, { enforceApproval: false }),
  filterItems: (items) => items,
  readHeadSha,
  readBaseFile: () => undefined,
});
const verifiedHead = readHeadSha();
const claim = () => approvedPlanForPr(state)?.undeclaredDeviations ?? null;
const before = claim();
const helpers = createGitHelpers(context);
const { success } =
  helper === "push"
    ? await helpers.pushWithHookRetry()
    : await helpers.validatePrePushHook("test validation");
const amended = readHeadSha() !== verifiedHead;
console.log(`\nRESULT ${JSON.stringify({ before, success, amended, after: claim() })}`);
