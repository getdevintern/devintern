/** What a review run says on a GitLab merge request, with a mocked GitLab API. */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { GitLabReviewsClient } from "../src/lib/code-host/gitlab/reviews";
import type { GitLabReviewContext } from "../src/lib/code-host/gitlab/reviews";
import { createReviewAdapter } from "../src/lib/code-host/review-provider-factory";
import { CONFIDENTIAL_REPLY, resolveFeedback } from "../src/lib/review/feedback-outcomes";
import { isWorkerComment } from "../src/lib/review/mention-trigger";

const SUMMARY = "## Summary\nRenamed the flag.\n---";
const block = (items: unknown[]) =>
  `<!-- devintern:feedback:start -->\n${JSON.stringify({ items })}\n<!-- devintern:feedback:end -->`;

const inline = (id: number, body: string) => ({
  id,
  path: "a.ts",
  line: 1,
  side: "RIGHT",
  diffHunk: "",
  body,
  reviewer: "alice",
  isReply: false,
});

/** F1 and F2 are inline, F3 is a top-level note. */
const MIXED = block([
  { id: "F1", outcome: "changed" },
  { id: "F2", outcome: "declined", reply: "It has no state." },
  { id: "F3", outcome: "answered", reply: "Yes, in docs/flags.md:3." },
]);

describe("GitLab review answers", () => {
  let dir: string;
  let saved: Record<string, string | undefined>;
  let replies: Array<{ ids: string[]; body: string }>;
  let notes: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gitlab-review-answers-"));
    const values = {
      WEBHOOK_QUEUE_DB: join(dir, "queue.db"),
      GITLAB_CODE_HOST_TOKEN: "test-token",
      DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
    };
    saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    Object.assign(process.env, values);
    replies = [];
    notes = [];
    spyOn(GitLabReviewsClient.prototype, "getReviewContext").mockResolvedValue({
      projectId: 9,
      projectPath: "acme/webapp",
      mergeRequest: { title: "Add flag", state: "opened", source_branch: "feature", sha: "head" },
      feedback: {
        prNumber: 3,
        prTitle: "Add flag",
        repository: "acme/webapp",
        branch: "feature",
        reviewer: "alice",
        reviewState: "commented",
        reviewBody: null,
        comments: [inline(1, "Rename this"), inline(2, "Use a class")],
        conversationComments: [
          { id: 3, body: "Is it documented?", author: "alice", createdAt: "2026-12-01T00:00:00Z" },
        ],
      },
      discussionIds: ["d1", "d2", "d3"],
      discussionByNoteId: { 1: "d1", 2: "d2", 3: "d3" },
      noteIds: [1, 2, 3],
    } as unknown as GitLabReviewContext);
    spyOn(GitLabReviewsClient.prototype, "replyToDiscussions").mockImplementation(
      async (_project, _iid, ids, body) => {
        replies.push({ ids: [...ids], body });
        return { replied: ids.length, failures: [] };
      },
    );
    spyOn(GitLabReviewsClient.prototype, "postMergeRequestNote").mockImplementation(
      async (_project, _iid, body) => {
        notes.push(body);
      },
    );
  });

  afterEach(() => {
    mock.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const adapter = () =>
    createReviewAdapter(
      {
        provider: "gitlab",
        instanceUrl: "https://gitlab.com",
        projectPath: "acme/webapp",
        number: 3,
        webUrl: "https://gitlab.com/acme/webapp/-/merge_requests/3",
      },
      false,
    );

  /** Load the feedback and settle it as `address-review` does. */
  async function settle(
    stdout: string,
    { codeChanged = false, confidential = false } = {},
  ): Promise<void> {
    const review = await adapter();
    const selection = await review.loadFeedback();
    const resolution = resolveFeedback({
      feedback: selection!.feedback,
      stdout,
      codeChanged,
      confidential,
    });
    if (codeChanged) await review.acknowledge(stdout, resolution);
    else await review.reportNoChanges(resolution);
  }

  test("the changed discussion keeps its reply, the others get their answer", async () => {
    await settle(`${SUMMARY}\n${MIXED}`, { codeChanged: true });
    expect(replies.map((reply) => reply.ids)).toEqual([["d1"], ["d2"], ["d3"]]);
    expect(replies[0]?.body).toContain("✅ Addressed this feedback in the latest commit.");
    expect(replies[0]?.body).toContain("Renamed the flag.");
    expect(replies[0]?.body).not.toContain("It has no state.");
    expect(replies[1]?.body).toContain("decided against this suggestion. It has no state.");
    expect(replies[2]?.body).toContain("No change made. Yes, in docs/flags.md:3.");
    expect(replies.every((reply) => isWorkerComment(reply.body))).toBe(true);
    expect(notes).toEqual([]);
    expect(await (await adapter()).loadFeedback()).toBeNull();
  });

  test("without a block, a change is acknowledged everywhere as before", async () => {
    await settle(SUMMARY, { codeChanged: true });
    expect(replies).toHaveLength(1);
    expect(replies[0]?.ids).toEqual(["d1", "d2", "d3"]);
    expect(notes).toEqual([]);
  });

  test("without a block or a change, the final answer is one MR note", async () => {
    await settle("The flag is fine as it is.");
    expect(replies).toEqual([]);
    expect(notes).toEqual([expect.stringContaining("No change made. The flag is fine as it is.")]);
    expect(notes.every(isWorkerComment)).toBe(true);
    expect(await (await adapter()).loadFeedback()).toBeNull();
  });

  test("a confidential change posts none of the agent's text", async () => {
    await settle(`${SUMMARY}\n${MIXED}`, { codeChanged: true, confidential: true });
    const bodies = replies.map((reply) => reply.body);
    expect(bodies.join("\n")).not.toMatch(/Renamed the flag|no state|docs\/flags/);
    expect(bodies[1]).toContain(CONFIDENTIAL_REPLY);
  });

  test("a failed reply does not throw, and nothing is asked again", async () => {
    spyOn(GitLabReviewsClient.prototype, "replyToDiscussions").mockResolvedValue({
      replied: 0,
      failures: ["d2: 502"],
    });
    await settle(MIXED, { codeChanged: true });
    expect(await (await adapter()).loadFeedback()).toBeNull();
  });
});
