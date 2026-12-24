import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { AssistantUsageLimits } from "../src/lib/assistant/usage-limits";
import { createGhHeadFetcher } from "../src/lib/plans/conformance";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { answerPlanQuestion } from "../src/lib/plans/plan-controls";
import { parseInterfaceVerdict } from "../src/lib/plans/interface-check";
import { formsPair } from "../src/lib/plans/interface-pairs";
import { buildPlanReport } from "../src/lib/plans/plan-report";
import { PlanSupervisor } from "../src/lib/plans/plan-supervisor";
import { readPlanView } from "../src/lib/plans/plan-view";
import { proposePlan } from "../src/lib/plans/propose-plan";
import { SupervisorToolbox } from "../src/lib/plans/supervisor-toolbox";
import type { SupervisorTurnSpec } from "../src/lib/plans/supervisor-turn";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS } from "../src/lib/workspace/config-assistant";
import { workspaceDbPath } from "../src/lib/workspace/paths";

setDefaultTimeout(30_000);

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "relay"
remote = "git@github.com:acme/relay.git"

[[repos]]
name = "cli"
remote = "git@github.com:acme/cli.git"
`;

const BRIEF = (what: string) =>
  `## Goal\n${what}\n\nChange only the files named here and keep the public API stable. ` +
  "Write the code in small commits and keep the existing style of the surrounding module. " +
  "Do not touch unrelated modules, configuration, or generated files in this change.\n\n" +
  "## Acceptance\n- the new behavior is covered by a test\n- `bun run test` passes\n";

const NOW = 1_800_000_000_000;
const RELAY_PR = "https://github.com/acme/relay/pull/346";
const CLI_PR = "https://github.com/acme/cli/pull/963";

const FIX_PR = "https://github.com/acme/cli/pull/970";

const DIFFS: Record<string, string> = {
  [FIX_PR]:
    "diff --git a/src/session.ts b/src/session.ts\n+const { accessToken, accessTokenExpiresAt } = body;",
  [RELAY_PR]:
    "diff --git a/src/token.ts b/src/token.ts\n+return json({ accessToken, accessTokenExpiresAt });",
  [CLI_PR]:
    "diff --git a/src/session.ts b/src/session.ts\n+const { accessToken, expiresAt } = body;",
};

const MISMATCH = {
  verdict: "mismatch",
  items: [
    {
      producer: "relay",
      consumer: "client",
      detail: "relay sends `accessTokenExpiresAt`, client reads `expiresAt`",
      evidence: "relay: src/token.ts:1; client: src/session.ts:1",
    },
  ],
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-interfaces-"));
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("pair detection", () => {
  const task = (localId: string, repo: string, dependsOn: string[] = []) => ({
    localId,
    repo,
    dependsOn,
  });

  test("tasks in different repos are a pair, linked or not", () => {
    const tasks = [task("a", "relay"), task("b", "cli"), task("c", "cli", ["a"])];
    expect(formsPair(tasks, tasks[0]!, tasks[1]!)).toBe(true);
    expect(formsPair(tasks, tasks[0]!, tasks[2]!)).toBe(true);
  });

  test("unlinked tasks in the same repo are a pair", () => {
    const tasks = [task("a", "relay"), task("b", "relay")];
    expect(formsPair(tasks, tasks[0]!, tasks[1]!)).toBe(true);
  });

  test("a dependency path in either direction, however long, is not a pair", () => {
    const tasks = [task("a", "relay"), task("b", "relay", ["a"]), task("c", "relay", ["b"])];
    for (const [x, y] of [
      [0, 1],
      [1, 0],
      [0, 2],
      [2, 0],
    ] as const) {
      expect(formsPair(tasks, tasks[x]!, tasks[y]!)).toBe(false);
    }
    expect(formsPair(tasks, tasks[0]!, tasks[0]!)).toBe(false);
  });
});

describe("paired verdict parsing", () => {
  const parse = (value: unknown) =>
    parseInterfaceVerdict(typeof value === "string" ? value : JSON.stringify(value), [
      "relay",
      "client",
    ]);
  const item = MISMATCH.items[0]!;

  test("accepts a match and a mismatch, also inside a fenced block", () => {
    expect(parse({ verdict: "matches", items: [] }).ok).toBe(true);
    expect(parse(MISMATCH).ok).toBe(true);
    expect(parse(`Done.\n\`\`\`json\n${JSON.stringify(MISMATCH)}\n\`\`\``).ok).toBe(true);
  });

  test.each([
    ["not JSON", "they look compatible"],
    ["an empty answer", " "],
    ["an unknown verdict", { verdict: "probably", items: [] }],
    ["an extra key", { verdict: "matches", items: [], note: "ok" }],
    ["an extra item key", { verdict: "mismatch", items: [{ ...item, severity: "high" }] }],
    ["a mismatch with no item", { verdict: "mismatch", items: [] }],
    ["a match that lists a mismatch", { verdict: "matches", items: [item] }],
    ["an item without evidence", { verdict: "mismatch", items: [{ ...item, evidence: "" }] }],
    ["a side outside the pair", { verdict: "mismatch", items: [{ ...item, consumer: "web" }] }],
    ["the same side twice", { verdict: "mismatch", items: [{ ...item, consumer: "relay" }] }],
  ])("rejects %s", (_name, value) => {
    expect(parse(value).ok).toBe(false);
  });
});

test("the head fetcher asks gh for the head commit and rejects an empty answer", async () => {
  const calls: string[][] = [];
  const fetch = createGhHeadFetcher(dir, async (args) => {
    calls.push(args);
    return { code: 0, stdout: calls.length === 1 ? "abc123\n" : "\n", stderr: "" };
  });
  expect(await fetch({ prUrl: RELAY_PR, repo: "relay" })).toBe("abc123");
  expect(calls[0]).toContain("headRefOid");
  await expect(fetch({ prUrl: RELAY_PR, repo: "relay" })).rejects.toThrow("no head commit");
});

// ---- the supervisor, on a real queue ----------------------------------------

const usageLimits: AssistantUsageLimits = { limitedUntil: () => null, record: () => NOW };

/** The diff a paired review's prompt points to for each side. */
function stagedDiffs(prompt: string): string[] {
  return [...prompt.matchAll(/^(\/.*pr-\d\.diff)$/gm)].map((m) => readFileSync(m[1]!, "utf8"));
}

/** A reviewer that compares the field the relay sends with the one the client reads. */
function fakeReview(prompt: string): string {
  const [sent, read] = stagedDiffs(prompt);
  const field = /accessToken, (\w+) \}/;
  return sent!.match(field)?.[1] === read!.match(field)?.[1]
    ? JSON.stringify({ verdict: "matches", items: [] })
    : JSON.stringify(MISMATCH);
}

function makeSupervisor(
  answer: (prompt: string) => string = fakeReview,
  duringReview: (supervisor: PlanSupervisor) => Promise<void> = async () => {},
  duringTurn: (spec: SupervisorTurnSpec) => void = () => {},
) {
  const paired: string[] = [];
  const turns: SupervisorTurnSpec[] = [];
  const heads: Record<string, string> = { [RELAY_PR]: "r1", [CLI_PR]: "c1", [FIX_PR]: "f1" };
  const opts = { conformanceReview: true };
  const supervisor: PlanSupervisor = new PlanSupervisor({
    workspaceDir: dir,
    settings: () => ({ ...opts, maxSupervisorTurns: 10, maxTurnsPerTask: 5, maxAutoRetries: 3 }),
    assistant: () => ({
      settings: { enabled: true, maxConcurrentTurns: DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS },
      checkoutPaths: [],
    }),
    harnessChain: () => ["claude-code"],
    supportedHarnesses: () => ["claude-code"],
    usageLimits,
    now: () => NOW,
    log: () => {},
    fetchDiff: async ({ prUrl }) => DIFFS[prUrl]!,
    fetchHead: async ({ prUrl }) => heads[prUrl]!,
    startBridge: async () => ({
      socketPath: join(dir, "x.sock"),
      token: "t",
      close: async () => {},
    }),
    launcher: async (spec) => {
      let text = "";
      if (spec.prompt.startsWith("You are the DevIntern interface reviewer")) {
        paired.push(spec.prompt);
        text = answer(spec.prompt);
        await duringReview(supervisor);
      } else if (spec.prompt.startsWith("You are the DevIntern conformance reviewer")) {
        text = JSON.stringify({ verdict: "conforms", items: [] });
      } else {
        turns.push(spec);
        duringTurn(spec);
      }
      spec.onEvent({ type: "text-delta", delta: text } as never);
      return { done: Promise.resolve(), kill: () => {} };
    },
  });
  /** Enough passes for the reviews and then the turn they ask for. */
  const run = async () => {
    for (let i = 0; i < 3; i++) {
      await supervisor.tick();
      await supervisor.idle();
    }
  };
  return { run, paired, turns, heads, opts };
}

/**
 * A relay task and a client task, both finished with a pull request, and a
 * third still queued so the plan stays active.
 */
function finishedPlan(): string {
  const proposed = proposePlan(
    dir,
    {
      title: "Token refresh",
      goal: "Refresh tokens through the relay",
      contract: "The relay returns the token and when it expires.",
      tasks: [
        { localId: "relay", title: "Relay", brief: BRIEF("Return the token"), repo: "relay" },
        { localId: "client", title: "Client", brief: BRIEF("Read the token"), repo: "cli" },
        {
          localId: "docs",
          title: "Docs",
          brief: BRIEF("Document the token"),
          repo: "relay",
          dependsOn: ["relay"],
        },
      ],
    },
    "cli",
  );
  if (!proposed.ok) throw new Error(proposed.errors.join("; "));
  const planId = proposed.plan.id;
  const enqueued = enqueuePlan({ workspaceDir: dir, planId, actor: "cli" });
  if (!enqueued.ok) throw new Error(enqueued.error);
  const queue = new InjectedTaskStore(workspaceDbPath(dir));
  const runs = new RunStore(workspaceDbPath(dir));
  try {
    for (let i = 0; i < 2; i++) {
      const claimed = queue.claimNext()!;
      const id = runs.createRun({
        origin: "local",
        tracker: "local",
        taskKey: claimed.taskKey,
        repo: claimed.repo,
      });
      const url = claimed.repo === "relay" ? RELAY_PR : CLI_PR;
      runs.setRunPr(id, { url, prNumber: claimed.repo === "relay" ? 346 : 963 });
      runs.finishRun(id, "succeeded");
      queue.finish(claimed.id, "done");
    }
  } finally {
    queue.close();
    runs.close();
  }
  return planId;
}

/** A review-feedback round that finished on the client's pull request. */
function fixRound(): void {
  const runs = new RunStore(workspaceDbPath(dir));
  try {
    const id = runs.createRun({
      origin: "pr_mention",
      repo: "acme/cli",
      prNumber: 963,
      prUrl: CLI_PR,
    });
    runs.finishRun(id, "succeeded");
  } finally {
    runs.close();
  }
}

/** A supervisor tool call, as a turn makes it. */
function callTool(planId: string, name: string, args: Record<string, unknown>) {
  return new SupervisorToolbox({ workspaceDir: dir, planId, now: () => NOW }).call(name, args);
}

function markMerged(repo: string, prNumber: number): void {
  const state = new WorkerState(workspaceDbPath(dir));
  try {
    state.recordAgentPr({ repo, prNumber });
    state.markAgentPrClosed(repo, prNumber, "merged");
  } finally {
    state.close();
  }
}

/** Add a fix-up for the pair, and run it to a pull request of its own. */
function deliverFix(planId: string, { mergeClientFirst = false } = {}): void {
  const added = callTool(planId, "add_plan_task", {
    localId: "fix",
    title: "Read accessTokenExpiresAt",
    brief: BRIEF("Read the expiry under the name the relay sends"),
    repo: "cli",
    fixes: ["relay", "client"],
    reason: "the relay's name is canonical",
  });
  expect(added).toMatchObject({ ok: true });
  const queue = new InjectedTaskStore(workspaceDbPath(dir));
  const runs = new RunStore(workspaceDbPath(dir));
  try {
    if (mergeClientFirst) markMerged("acme/cli", 963);
    const { taskKey } = readPlanView(dir, planId)!.tasks.find((task) => task.localId === "fix")!;
    // The docs task is queued ahead of the fix; leave it running.
    let claimed = queue.claimNext()!;
    while (claimed.taskKey !== taskKey) claimed = queue.claimNext()!;
    const id = runs.createRun({
      origin: "local",
      tracker: "local",
      taskKey: claimed.taskKey,
      repo: claimed.repo,
    });
    runs.setRunPr(id, { url: FIX_PR, prNumber: 970 });
    runs.finishRun(id, "succeeded");
    queue.finish(claimed.id, "done");
  } finally {
    queue.close();
    runs.close();
  }
}

function followUpsOf(planId: string): string {
  const report = buildPlanReport(readPlanView(dir, planId, 500)!, {
    outcome: "blocked",
    endedAt: NOW,
    runs: 2,
  });
  return report.split("## Open follow-ups")[1]!;
}

/** A reviewer that finds the mismatch unless a fix-up for it is listed. */
const reviewWithFixes = (prompt: string) =>
  prompt.includes("### Fixes made since") && prompt.includes("Read accessTokenExpiresAt")
    ? JSON.stringify({ verdict: "matches", items: [] })
    : fakeReview(prompt);

/** The paired reviews of the two original tasks. */
const originalPair = (planId: string) =>
  events(planId, "interface_verdict").filter(
    (event) => JSON.stringify(event.detail.pair) === '["relay","client"]',
  );

const mismatchOf = (planId: string, localId: string) =>
  readPlanView(dir, planId)!
    .tasks.find((task) => task.localId === localId)!
    .interfaces!.find((review) => review.with === (localId === "relay" ? "client" : "relay"))!;

const events = (planId: string, kind: string) =>
  readPlanView(dir, planId, 500)!.events.filter((event) => event.kind === kind);

describe("paired interface review", () => {
  test("a field sent under one name and read under another raises a mismatch trigger", async () => {
    const planId = finishedPlan();
    const { run, paired, turns } = makeSupervisor();
    await run();

    // Both tasks finishing asks for the pair once.
    expect(paired).toHaveLength(1);
    expect(paired[0]).toContain("Return the token");
    expect(paired[0]).toContain("Read the token");
    expect(paired[0]).toContain("The relay returns the token and when it expires.");
    expect(events(planId, "interface_verdict")).toMatchObject([
      { detail: { pair: ["relay", "client"], heads: ["r1", "c1"], verdict: "mismatch" } },
    ]);

    // The supervisor's turn sees the mismatch and both briefs.
    const prompt = turns[0]!.prompt;
    expect(prompt).toContain("Why you are called (interface_mismatch)");
    expect(prompt).toContain("relay sends `accessTokenExpiresAt`, client reads `expiresAt`");
    expect(prompt).toContain("Return the token");
    expect(prompt).toContain("Read the token");

    const view = readPlanView(dir, planId)!;
    expect(view.tasks.slice(0, 2).map((task) => task.interfaces?.[0])).toMatchObject([
      { with: "client", verdict: "mismatch" },
      { with: "relay", verdict: "mismatch" },
    ]);
    // The turn changed nothing, so a person is asked.
    expect(view.questions.map((q) => q.question).join("\n")).toContain("accessTokenExpiresAt");
  });

  test("a pair is reviewed once per combination of head commits", async () => {
    const planId = finishedPlan();
    const { run, paired, heads } = makeSupervisor(() =>
      JSON.stringify({ verdict: "matches", items: [] }),
    );
    await run();
    expect(paired).toHaveLength(1);

    fixRound(); // pushed nothing
    await run();
    expect(events(planId, "task_pr_updated")).toHaveLength(1);
    expect(paired).toHaveLength(1);

    heads[CLI_PR] = "c2";
    fixRound();
    await run();
    expect(paired).toHaveLength(2);
    expect(events(planId, "interface_verdict")).toHaveLength(2);
  });

  test("a push made while the pair is being reviewed gets its own review", async () => {
    const planId = finishedPlan();
    let pushed = false;
    const { run, paired, heads } = makeSupervisor(
      () => JSON.stringify({ verdict: "matches", items: [] }),
      async (supervisor) => {
        if (pushed) return;
        pushed = true;
        heads[CLI_PR] = "c2";
        fixRound();
        await supervisor.tick(); // the rules pass runs while the review does
      },
    );
    await run();
    expect(paired).toHaveLength(2);
    expect(events(planId, "interface_verdict").map((event) => event.detail.heads)).toEqual([
      ["r1", "c1"],
      ["r1", "c2"],
    ]);
  });

  test("the final report lists an unresolved mismatch once under open follow-ups", async () => {
    const planId = finishedPlan();
    const { run } = makeSupervisor();
    await run();
    const report = buildPlanReport(readPlanView(dir, planId, 500)!, {
      outcome: "blocked",
      endedAt: NOW,
      runs: 2,
    });
    const followUps = report.split("## Open follow-ups")[1]!;
    expect(followUps.match(/unresolved interface mismatch/g)).toHaveLength(1);
    expect(followUps).toContain("relay and client have an unresolved interface mismatch");
  });

  test.each([
    ["while both pull requests are open", false],
    ["after the pull request it fixes was merged", true],
  ])("a delivered fix-up has the pair reviewed again %s", async (_name, mergeClientFirst) => {
    const planId = finishedPlan();
    const { run } = makeSupervisor(reviewWithFixes);
    await run();
    expect(followUpsOf(planId)).toContain("unresolved interface mismatch");

    deliverFix(planId, { mergeClientFirst });
    await run();

    expect(originalPair(planId).map((event) => event.detail)).toMatchObject([
      { verdict: "mismatch" },
      { verdict: "matches", heads: ["r1", "c1"], fixHeads: ["fix@f1"] },
    ]);
    expect(mismatchOf(planId, "relay").verdict).toBe("matches");
    expect(followUpsOf(planId)).not.toContain("relay and client have an unresolved");
  });

  test("a fix-up that did not fix it is reviewed again once it is pushed to", async () => {
    const planId = finishedPlan();
    const { run, heads } = makeSupervisor((prompt) => fakeReview(prompt));
    await run();
    deliverFix(planId);
    await run();
    expect(originalPair(planId)).toHaveLength(2);

    const push = () => {
      const runs = new RunStore(workspaceDbPath(dir));
      try {
        const id = runs.createRun({
          origin: "pr_mention",
          repo: "acme/cli",
          prNumber: 970,
          prUrl: FIX_PR,
        });
        runs.finishRun(id, "succeeded");
      } finally {
        runs.close();
      }
    };
    push(); // pushed nothing
    await run();
    expect(originalPair(planId)).toHaveLength(2);

    heads[FIX_PR] = "f2";
    push();
    await run();
    expect(originalPair(planId).map((event) => event.detail.fixHeads)).toEqual([
      undefined,
      ["fix@f1"],
      ["fix@f2"],
    ]);
  });

  test("the supervisor can accept a mismatch, so no question or follow-up remains", async () => {
    let planId = "";
    const results: unknown[] = [];
    const { run, turns } = makeSupervisor(fakeReview, undefined, () => {
      const toolbox = new SupervisorToolbox({ workspaceDir: dir, planId, now: () => NOW });
      results.push(
        toolbox.call("accept_verdict", { task: "client", with: "relay", reason: "unused field" }),
      );
    });
    planId = finishedPlan();
    await run();
    expect(turns).toHaveLength(1);
    expect(results).toMatchObject([{ ok: true }]);
    expect(mismatchOf(planId, "relay")).toMatchObject({ verdict: "mismatch", accepted: true });
    expect(followUpsOf(planId)).not.toContain("unresolved interface mismatch");
    // Nothing left to accept.
    expect(
      callTool(planId, "accept_verdict", { task: "relay", with: "client", reason: "again" }),
    ).toMatchObject({ ok: false });
  });

  test("a person's accept on the supervisor's question accepts the mismatch", async () => {
    const planId = finishedPlan();
    const { run } = makeSupervisor();
    await run();
    const question = readPlanView(dir, planId)!.questions.find((q) => q.status === "open")!;
    expect(answerPlanQuestion(dir, planId, question.id, "accept", "dana")).toMatchObject({
      ok: true,
    });
    expect(events(planId, "accept_verdict")[0]!.detail).toEqual({
      questionId: question.id,
      pair: ["relay", "client"],
    });
    expect(mismatchOf(planId, "client").accepted).toBe(true);
    expect(followUpsOf(planId)).not.toContain("unresolved interface mismatch");
  });

  test("an accepted mismatch is not raised again after later pushes", async () => {
    const planId = finishedPlan();
    // A reviewer that finds the mismatch unless it is told it was accepted.
    const { run, paired, turns, heads } = makeSupervisor((prompt) =>
      prompt.includes("## Mismatches already accepted")
        ? JSON.stringify({ verdict: "matches", items: [] })
        : fakeReview(prompt),
    );
    await run();
    const question = readPlanView(dir, planId)!.questions.find((q) => q.status === "open")!;
    answerPlanQuestion(dir, planId, question.id, "accept", "dana");

    // The second push follows a `matches` verdict: the acceptance still holds.
    for (const head of ["c2", "c3"]) {
      heads[CLI_PR] = head;
      fixRound();
      await run();
    }

    expect(paired).toHaveLength(3);
    expect(paired[0]).not.toContain("## Mismatches already accepted");
    for (const prompt of paired.slice(1)) {
      expect(prompt).toContain(
        "relay → client: relay sends `accessTokenExpiresAt`, client reads `expiresAt` (accepted: by dana)",
      );
    }
    expect(turns).toHaveLength(1);
    expect(readPlanView(dir, planId)!.questions.filter((q) => q.status === "open")).toEqual([]);
    expect(followUpsOf(planId)).not.toContain("unresolved interface mismatch");
  });

  test("an unusable answer is recorded, not guessed at, and not repeated", async () => {
    const planId = finishedPlan();
    const { run, paired, turns } = makeSupervisor(() => "they disagree about the expiry field");
    await run();
    fixRound();
    await run();
    expect(paired).toHaveLength(1);
    expect(events(planId, "interface_failed")).toHaveLength(1);
    expect(events(planId, "interface_verdict")).toEqual([]);
    expect(turns).toEqual([]);
  });

  test("conformance_review = false runs no paired review", async () => {
    const planId = finishedPlan();
    const { run, paired, opts } = makeSupervisor();
    opts.conformanceReview = false;
    await run();
    expect(paired).toEqual([]);
    expect(events(planId, "interface_verdict")).toEqual([]);
  });
});
