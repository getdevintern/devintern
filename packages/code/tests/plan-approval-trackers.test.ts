/** Each tracker client recognizes the plan it posted as DevIntern's own comment. */

import { describe, expect, test } from "bun:test";

import { AsanaTaskTrackerClient } from "../src/lib/trackers/asana/asana-task-tracker-client";
import { AzureDevOpsTaskTrackerClient } from "../src/lib/trackers/azure-devops/azure-devops-task-tracker-client";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import { GitHubTaskTrackerClient } from "../src/lib/trackers/github/github-task-tracker-client";
import { GitLabTaskTrackerClient } from "../src/lib/trackers/gitlab/gitlab-task-tracker-client";
import { JiraTaskTrackerClient } from "../src/lib/trackers/jira/jira-task-tracker-client";
import { LinearTaskTrackerClient } from "../src/lib/trackers/linear/linear-task-tracker-client";
import { formatPlanApprovalMarkdown } from "../src/lib/trackers/shared/markdown-comment-formatter";
import { TrelloTaskTrackerClient } from "../src/lib/trackers/trello/trello-task-tracker-client";

const AT = "2026-05-01T10:00:00.000Z";
const PLAN = "Add a CSV export.\n\n**Approach**\n\n1. Add `src/export.ts`\n\n**Tests:** unit";

/** A tracker whose API stand-in stores what is posted and lists it back. */
type Fixture = (posted: unknown[]) => { client: TaskTrackerClient; key: string };

function withApi<T extends TaskTrackerClient>(client: T, field: string, api: object): T {
  (client as unknown as Record<string, object>)[field] = api;
  return client;
}

const fixtures: Record<string, Fixture> = {
  jira: (posted) => {
    const client = new JiraTaskTrackerClient("https://example.atlassian.net", "a@b.c", "token");
    client.jiraApiCall = async (method, _url, body) => {
      if (method === "POST") {
        posted.push((body as { body: unknown }).body);
        return {};
      }
      return {
        comments: posted.map((content, id) => ({
          id: String(id),
          author: { displayName: "Bot" },
          created: AT,
          updated: AT,
          body: content,
        })),
        total: posted.length,
      };
    };
    return { client, key: "PROJ-1" };
  },
  linear: (posted) => ({
    key: "ENG-1",
    client: withApi(new LinearTaskTrackerClient({ apiKey: "k" }), "linearClient", {
      getIssueIdByIdentifier: async () => "uuid",
      createComment: async (_id: string, body: string) => void posted.push(body),
      getIssueComments: async () =>
        posted.map((body, id) => ({ id: String(id), body, createdAt: AT, updatedAt: AT })),
    }),
  }),
  github: (posted) => ({
    key: "7",
    client: withApi(new GitHubTaskTrackerClient("t", "acme", "webapp"), "githubClient", {
      getRepositoryVisibility: async () => "private",
      createIssueComment: async (_id: number, body: string) => void posted.push(body),
      listIssueComments: async () =>
        posted.map((body, id) => ({ id, body, user: { login: "bot" }, created_at: AT })),
    }),
  }),
  gitlab: (posted) => ({
    key: "7",
    client: withApi(new GitLabTaskTrackerClient("t", "acme/webapp"), "gitlabClient", {
      createIssueComment: async (_id: number, body: string) => void posted.push(body),
      listIssueComments: async () =>
        posted.map((body, id) => ({ id, body, author: { username: "bot" }, created_at: AT })),
    }),
  }),
  trello: (posted) => ({
    key: "sL1",
    client: withApi(new TrelloTaskTrackerClient("k", "t"), "trelloClient", {
      postCardComment: async (_id: string, body: string) => void posted.push(body),
      getCardComments: async () =>
        posted.map((text, id) => ({ id: String(id), date: AT, data: { text } })),
    }),
  }),
  asana: (posted) => ({
    key: "1200000000000001",
    client: withApi(new AsanaTaskTrackerClient("pat"), "asanaClient", {
      createStory: async (_id: string, body: string) => void posted.push(body),
      getStories: async () => posted.map((text, id) => ({ gid: String(id), text, created_at: AT })),
    }),
  }),
  "azure-devops": (posted) => ({
    key: "4211",
    client: withApi(new AzureDevOpsTaskTrackerClient("org", "pat", "Proj"), "azureClient", {
      addComment: async (_id: number, html: string) => void posted.push(html),
      getComments: async () => posted.map((text, id) => ({ id, text, createdDate: AT })),
    }),
  }),
};

describe.each(Object.entries(fixtures))("%s", (_name, fixture) => {
  test("leaves the plan out of the human comments and finds it as the open marker", async () => {
    const posted: unknown[] = [];
    const { client, key } = fixture(posted);
    expect(await client.hasIncompleteImplementationMarker(key)).toBe(false);
    await client.postComment(key, { format: "markdown", body: formatPlanApprovalMarkdown(PLAN) });
    expect(posted).toHaveLength(1);
    expect(await client.getComments(key)).toEqual([]);
    expect(await client.hasIncompleteImplementationMarker(key)).toBe(true);
  });
});
