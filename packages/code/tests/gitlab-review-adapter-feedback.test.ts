/** Typed feedback (a Linear session reply) applied to a GitLab MR, with a mocked GitLab API. */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { GitLabReviewsClient } from "../src/lib/code-host/gitlab/reviews";
import type { GitLabReviewContext } from "../src/lib/code-host/gitlab/reviews";
import { createReviewAdapter } from "../src/lib/code-host/review-provider-factory";
import type { MentionTrigger } from "../src/lib/review/mention-trigger";

const TRIGGER: MentionTrigger = {
  kind: "dashboard",
  proposalId: "linear-1",
  body: "Rename the flag",
  actor: "linear:Sam",
};

describe("GitLab adapter with typed feedback", () => {
  let dir: string;
  let saved: Record<string, string | undefined>;
  let notes: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gitlab-adapter-feedback-"));
    const values = {
      WEBHOOK_QUEUE_DB: join(dir, "queue.db"),
      GITLAB_CODE_HOST_TOKEN: "test-token",
      DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
    };
    saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    Object.assign(process.env, values);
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
        reviewer: "GitLab reviewer",
        reviewState: "commented",
        reviewBody: null,
        comments: [],
      },
      discussionIds: [],
      discussionByNoteId: {},
      noteIds: [],
    } as unknown as GitLabReviewContext);
    spyOn(GitLabReviewsClient.prototype, "replyToDiscussions").mockResolvedValue({
      replied: 0,
      failures: [],
    });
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

  const adapterFor = (mention?: MentionTrigger) =>
    createReviewAdapter(
      {
        provider: "gitlab",
        instanceUrl: "https://gitlab.com",
        projectPath: "acme/webapp",
        number: 3,
        webUrl: "https://gitlab.com/acme/webapp/-/merge_requests/3",
      },
      false,
      { mention },
    );

  test("the reply is the feedback, even without pending MR notes", async () => {
    const adapter = await adapterFor(TRIGGER);
    const selection = await adapter.loadFeedback();

    expect(selection?.dashboardRequest).toEqual(TRIGGER);
    expect(selection?.feedback.reviewer).toBe("Sam (Linear)");
    expect(selection?.feedback.conversationComments?.map((c) => c.body)).toEqual([
      "Rename the flag",
    ]);
  });

  test("notes the outcome on the MR without quoting the Linear text", async () => {
    const adapter = await adapterFor(TRIGGER);
    await adapter.loadFeedback();
    await adapter.acknowledge("done");
    await adapter.reportNoChanges?.();

    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain("Addressed feedback requested from a Linear agent session");
    expect(notes[1]).toContain("The agent made no changes");
    expect(notes.join()).not.toContain("Rename the flag");
  });

  test("a run without typed feedback and without pending notes does nothing", async () => {
    const adapter = await adapterFor();
    expect(await adapter.loadFeedback()).toBeNull();
    await adapter.reportNoChanges();
    expect(notes).toEqual([]);
  });
});
