import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  dashboardFeedbackReply,
  MAX_REPLY_QUOTE_CHARS,
} from "../src/lib/review/dashboard-feedback";
import {
  DASHBOARD_FEEDBACK_ENV,
  formatMentionArg,
  mentionTriggerKey,
  parseMentionArg,
  readDashboardFeedback,
} from "../src/lib/review/mention-trigger";
import type { DashboardFeedbackTrigger } from "../src/lib/review/mention-trigger";
import { RunStore } from "../src/lib/state/run-recorder";
import { createDashboardFeedbackDispatcher } from "../src/lib/workspace/fleet-events";
import type { AddressPr } from "../src/lib/workspace/pr-feedback-runs";

const TRIGGER: DashboardFeedbackTrigger = {
  kind: "dashboard",
  proposalId: "p_abc",
  body: "Split the migration.\nKeep @devintern out of it.",
  actor: "dashboard:alice@example.com",
  chatId: "chat-1",
};

describe("dashboard feedback trigger", () => {
  test("is a distinct trigger that never parses as a GitHub comment", () => {
    expect(formatMentionArg(TRIGGER)).toBe("dashboard:p_abc");
    expect(mentionTriggerKey(TRIGGER)).toBe("dashboard:p_abc");
    expect(parseMentionArg("dashboard:p_abc")).toBeUndefined();
    expect(formatMentionArg({ kind: "review", id: 7 })).toBe("review:7");
  });

  test("the text travels in the environment, not in argv", () => {
    const env = { [DASHBOARD_FEEDBACK_ENV]: JSON.stringify(TRIGGER) };
    expect(readDashboardFeedback("dashboard:p_abc", env)).toEqual(TRIGGER);
    // Another proposal's arg, a missing env and garbage all read as nothing.
    expect(readDashboardFeedback("dashboard:p_other", env)).toBeUndefined();
    expect(readDashboardFeedback("dashboard:p_abc", {})).toBeUndefined();
    expect(readDashboardFeedback("dashboard:p_abc", { [DASHBOARD_FEEDBACK_ENV]: "{" })).toBe(
      undefined,
    );
  });
});

describe("the reply on the PR", () => {
  test("quotes the request and names the caller and origin", () => {
    const reply = dashboardFeedbackReply(TRIGGER, "addressed");
    expect(reply).toContain(
      "Addressed feedback requested from the DevIntern dashboard by `alice@example.com`:",
    );
    expect(reply).toContain("> Split the migration.\n> Keep @​devintern out of it.");
    // A worker comment: the mention gates skip it.
    expect(reply).toContain("<!-- devintern:dashboard-feedback:p_abc -->");
  });

  test("says so when the run made no change, with the same quote", () => {
    const reply = dashboardFeedbackReply(TRIGGER, "no_changes");
    expect(reply).toContain("The agent made no changes for feedback requested");
    expect(reply).toContain("> Split the migration.");
  });

  test("a long request is truncated in the quote only", () => {
    const long = { ...TRIGGER, body: "x".repeat(MAX_REPLY_QUOTE_CHARS * 3) };
    const reply = dashboardFeedbackReply(long, "addressed");
    expect(reply).toContain(`> ${"x".repeat(MAX_REPLY_QUOTE_CHARS)}…`);
    expect(reply).not.toContain("x".repeat(MAX_REPLY_QUOTE_CHARS + 1));
    // The trigger (and so the run record's stage detail) keeps the full text.
    expect(long.body).toHaveLength(MAX_REPLY_QUOTE_CHARS * 3);
  });
});

describe("dashboard dispatcher", () => {
  function setup(outcomes: Array<boolean | "deferred">, blockedUntil?: number) {
    const calls: Array<{ slug: string; prNumber: number; trigger: unknown }> = [];
    const sleeps: number[] = [];
    let done: () => void = () => {};
    const finished = new Promise<void>((resolve) => (done = resolve));
    const addressPr: AddressPr = async (slug, prNumber, trigger) => {
      calls.push({ slug, prNumber, trigger });
      const outcome = outcomes.shift() ?? true;
      if (outcome !== "deferred") queueMicrotask(done);
      return outcome;
    };
    const dispatch = createDashboardFeedbackDispatcher(addressPr, {
      blockedUntil: () => blockedUntil,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => 1_000,
    });
    return { dispatch, calls, sleeps, finished };
  }

  const request = { slug: "acme/web", prNumber: 787, trigger: TRIGGER };

  test("sends one run through the same address pipeline, once per proposal", async () => {
    const { dispatch, calls, finished } = setup([true]);
    const first = await dispatch(request);
    await finished;
    expect(calls).toEqual([{ slug: "acme/web", prNumber: 787, trigger: TRIGGER }]);
    expect(first.message).toContain("Queued");
    const second = await dispatch(request);
    expect(second.message).toContain("already sent");
    expect(calls).toHaveLength(1);
  });

  test("a usage limit queues the run, says so, and retries until it starts", async () => {
    const { dispatch, calls, sleeps, finished } = setup(
      ["deferred", "deferred", true],
      1_000 + 90_000,
    );
    const result = await dispatch(request);
    expect(result.message).toContain("paused by a usage limit");
    await finished;
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([90_000, 90_000]);
  });
});

describe("dashboard dispatcher failures", () => {
  test.each([
    ["a run that did not complete", [false] as Array<boolean | "deferred">],
    ["a run that throws", ["throw"] as unknown as Array<boolean | "deferred">],
  ])("%s releases the proposal so it can be re-sent", async (_name, outcomes) => {
    let calls = 0;
    const addressPr: AddressPr = async () => {
      calls++;
      const outcome = outcomes.shift();
      if ((outcome as unknown) === "throw") throw new Error("boom");
      return outcome ?? true;
    };
    const dispatch = createDashboardFeedbackDispatcher(addressPr, {
      blockedUntil: () => undefined,
      sleep: async () => {},
      now: () => 1_000,
    });
    const request = { slug: "acme/web", prNumber: 787, trigger: TRIGGER };
    await dispatch(request);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await dispatch(request)).message).toContain("Queued");
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test("a request dropped after the deadline is released", async () => {
    let t = 0;
    const addressPr: AddressPr = async () => "deferred";
    const dispatch = createDashboardFeedbackDispatcher(addressPr, {
      blockedUntil: () => undefined,
      sleep: async () => {
        t += 100;
      },
      now: () => t,
      maxWaitMs: 150,
    });
    const request = { slug: "acme/web", prNumber: 787, trigger: TRIGGER };
    await dispatch(request);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await dispatch(request)).message).toContain("Queued");
  });
});

describe("run lineage", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dashboard-feedback-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("records the chat, proposal and caller, and finds the run by proposal", () => {
    const runs = new RunStore(join(dir, "queue.db"));
    try {
      const id = runs.createRun({
        origin: "pr_mention",
        repo: "acme/web",
        prNumber: 787,
        dashboardChatId: "chat-1",
        dashboardProposalId: "p_abc",
        dashboardActor: "dashboard:alice@example.com",
      });
      runs.createRun({ origin: "pr_mention", repo: "acme/web", prNumber: 787 });
      expect(runs.getRun(id)).toMatchObject({
        dashboardChatId: "chat-1",
        dashboardProposalId: "p_abc",
        dashboardActor: "dashboard:alice@example.com",
      });
      const found = runs.listRuns({ proposalId: "p_abc", limit: 10, offset: 0 });
      expect(found.map((run) => run.id)).toEqual([id]);
    } finally {
      runs.close();
    }
  });
});
