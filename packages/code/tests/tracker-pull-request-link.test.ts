/**
 * Which trackers show a pull request on the ticket. Request shapes are covered
 * in `packages/task-trackers/pull-request-link.test.ts`.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { PRManager } from "../src/lib/code-host/manager";
import { sourceIssue } from "../src/lib/code-host/issue-reference";
import { implementationCommitMessage } from "../src/lib/task/confidential";
import { linkPullRequestToTask } from "../src/lib/task/link-pull-request";
import { GitHubTaskTrackerClient } from "../src/lib/trackers/github/github-task-tracker-client";
import { GitLabTaskTrackerClient } from "../src/lib/trackers/gitlab/gitlab-task-tracker-client";
import { JiraTaskTrackerClient } from "../src/lib/trackers/jira/jira-task-tracker-client";
import { MarkdownTaskTrackerClient } from "../src/lib/trackers/markdown/markdown-task-tracker-client";
import { isDevInternCommentText } from "../src/lib/trackers/shared/markdown-comment-formatter";
import type { Task } from "../src/types/task-tracker";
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
            { id: "1", name: "PR #163", url: PR_URL, isUpload: false },
            {
              id: "2",
              name: "spec.txt",
              url: "https://files.example.com/spec.txt",
              isUpload: true,
            },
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

describe("GitHub issue delivered by a pull request", () => {
  const originalToken = process.env.GITHUB_TOKEN;
  afterEach(() => {
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
  });

  /** Fetch issue 262, open its pull request in `repository`, and link the two. */
  async function deliver(repository: string, title = "Expand the greeting") {
    process.env.GITHUB_TOKEN = "test-token";
    const url = `https://github.com/${repository}/pull/7`;
    let pull = { title: "", body: "" };
    const comments: string[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/pulls") && init?.method === "POST") {
        pull = JSON.parse(String(init.body));
        return Response.json({ html_url: url, number: 7 }, { status: 201 });
      }
      if (path.endsWith("/issues/7")) return Response.json({ number: 7, ...pull });
      if (path.endsWith("/comments")) {
        if (init?.method !== "POST") return Response.json([]);
        comments.push(JSON.parse(String(init.body)).body);
        return Response.json({ id: 1 }, { status: 201 });
      }
      return Response.json({
        number: 262,
        title,
        body: "",
        html_url: "https://github.com/acme/app/issues/262",
      });
    }) as typeof fetch;
    const tracker = new GitHubTaskTrackerClient("test-token", "acme", "app");
    const task = await tracker.getTask("262");
    const manager = new PRManager();
    manager.detectRepository = async () => ({
      platform: "github",
      provider: "github",
      instanceUrl: "https://github.com",
      projectPath: repository,
      repository,
    });
    await manager.createPullRequest(task, "feature/262", "main", undefined, {
      labels: [],
      issue: sourceIssue(tracker, task),
    });
    await linkPullRequestToTask({ tracker, taskKey: task.key, summary: task.summary, url });
    return { pull, comments };
  }

  test("closes the issue and needs no link comment in the same repository", async () => {
    const { pull, comments } = await deliver("acme/app");
    expect(pull.body).toContain("Closes #262: Expand the greeting");
    expect(comments).toEqual([]);
  });

  test("references the issue and comments from another repository", async () => {
    const { pull, comments } = await deliver("acme/api");
    expect(pull.body).toContain("Task acme/app#262: Expand the greeting");
    expect(pull.body).not.toContain("Closes");
    expect(comments).toHaveLength(1);
  });

  test("an issue title cannot close another issue from the PR or a commit", async () => {
    const title = "Fixes #1 in the parser";
    const { pull } = await deliver("acme/app", title);
    const commit = implementationCommitMessage("262", title, false);
    for (const text of [pull.title, pull.body, commit]) expect(text).not.toMatch(/fixes\s+#1/i);
    expect(pull.title).toBe("[262] F\u200Bixes #1 in the parser");
  });
});

describe("issue behind a task", () => {
  const task = (key: string, raw: unknown) => ({ key, raw }) as Task;

  test("a transferred GitHub issue belongs to its new repository", () => {
    const tracker = new GitHubTaskTrackerClient("t", "acme", "app");
    const raw = { number: 3, html_url: "https://github.com/acme/moved/issues/3" };
    expect(tracker.issueReference(task("262", raw))).toMatchObject({
      projectPath: "acme/moved",
      number: 3,
    });
  });

  test("a GitLab project configured by id is named from the issue URL", () => {
    const options = { baseUrl: "https://gitlab.example.com/git" };
    const tracker = new GitLabTaskTrackerClient("t", "42", options);
    const raw = { iid: 5, web_url: "https://gitlab.example.com/git/acme/web/app/-/issues/5" };
    expect(tracker.issueReference(task("5", raw))).toEqual({
      provider: "gitlab",
      instanceUrl: "https://gitlab.example.com/git",
      projectPath: "acme/web/app",
      number: 5,
    });
    expect(tracker.issueReference(task("5", { iid: 5 }))).toBeUndefined();
  });

  test("other trackers never name one, even with a numeric key", () => {
    expect(sourceIssue(new MarkdownTaskTrackerClient(), task("262", {}))).toBeUndefined();
    const jira = new JiraTaskTrackerClient("https://acme.atlassian.net", "a@example.com", "t");
    expect(sourceIssue(jira, task("262", {}))).toBeUndefined();
  });
});
