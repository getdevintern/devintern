/**
 * Which trackers show a pull request on the ticket. Request shapes are covered
 * in `packages/task-trackers/pull-request-link.test.ts`.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { linkPullRequestToTask } from "../src/lib/task/link-pull-request";
import { JiraTaskTrackerClient } from "../src/lib/trackers/jira/jira-task-tracker-client";
import { MarkdownTaskTrackerClient } from "../src/lib/trackers/markdown/markdown-task-tracker-client";
import { isDevInternCommentText } from "../src/lib/trackers/shared/markdown-comment-formatter";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import { TrelloTaskTrackerClient } from "../src/lib/trackers/trello/trello-task-tracker-client";

const originalFetch = globalThis.fetch;
const PR_URL = "https://github.com/acme/app/pull/163";

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("pull request link per tracker", () => {
  test("a refused link is logged and does not fail the run", async () => {
    const tracker = new JiraTaskTrackerClient("https://acme.atlassian.net", "a@example.com", "t");
    tracker.jiraApiCall = async () => {
      throw new Error("link refused");
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await linkPullRequestToTask({ tracker, taskKey: "ENG-1", summary: "x", url: PR_URL });
      expect(warn.mock.calls.join("\n")).toContain("link refused");
    } finally {
      warn.mockRestore();
    }
  });

  test("markdown tasks get no link", () => {
    const tracker: TaskTrackerClient = new MarkdownTaskTrackerClient();
    expect(tracker.linkPullRequest).toBeUndefined();
  });

  test("link comments are not fed back to the agent", () => {
    expect(isDevInternCommentText(`🔗 Pull request linked by DevIntern\n\n${PR_URL}`)).toBe(true);
  });

  test("a linked pull request is not downloaded as a Trello attachment", async () => {
    const fetched: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      fetched.push(url);
      return url.includes("/attachments?")
        ? Response.json([
            { name: "PR #163", url: PR_URL },
            { name: "spec.txt", url: "https://files.example.com/spec.txt" },
          ])
        : new Response("spec");
    }) as typeof fetch;
    const dir = mkdtempSync(join(tmpdir(), "trello-pr-link-"));
    try {
      await new TrelloTaskTrackerClient("k", "t").downloadAttachments("abc12345", dir);
      expect(readdirSync(dir)).toEqual(["spec.txt"]);
      expect(fetched).not.toContain(PR_URL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
