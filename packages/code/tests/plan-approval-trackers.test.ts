/**
 * Each tracker client recognizes the plan it posted as DevIntern's own comment,
 * and a person's answer to it is read the same way from every stored format.
 */

import { describe, expect, test } from "bun:test";

import { readPlanAnswer } from "../src/lib/task/plan-approval/answer";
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
        return { created: AT };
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
      createComment: async (_id: string, body: string) => {
        posted.push(body);
        return { id: "1", createdAt: AT };
      },
      getIssueComments: async () =>
        posted.map((body, id) => ({ id: String(id), body, createdAt: AT, updatedAt: AT })),
    }),
  }),
  github: (posted) => ({
    key: "7",
    client: withApi(new GitHubTaskTrackerClient("t", "acme", "webapp"), "githubClient", {
      getRepositoryVisibility: async () => "private",
      createIssueComment: async (_id: number, body: string) => {
        posted.push(body);
        return { created_at: AT };
      },
      listIssueComments: async () =>
        posted.map((body, id) => ({ id, body, user: { login: "bot" }, created_at: AT })),
    }),
  }),
  gitlab: (posted) => ({
    key: "7",
    client: withApi(new GitLabTaskTrackerClient("t", "acme/webapp"), "gitlabClient", {
      createIssueComment: async (_id: number, body: string) => {
        posted.push(body);
        return { created_at: AT };
      },
      listIssueComments: async () =>
        posted.map((body, id) => ({ id, body, author: { username: "bot" }, created_at: AT })),
    }),
  }),
  trello: (posted) => ({
    key: "sL1",
    client: withApi(new TrelloTaskTrackerClient("k", "t"), "trelloClient", {
      postCardComment: async (_id: string, body: string) => {
        posted.push(body);
        return { date: AT };
      },
      getCardComments: async () =>
        posted.map((text, id) => ({ id: String(id), date: AT, data: { text } })),
    }),
  }),
  asana: (posted) => ({
    key: "1200000000000001",
    client: withApi(new AsanaTaskTrackerClient("pat"), "asanaClient", {
      createStory: async (_id: string, body: string) => {
        posted.push(body);
        return { created_at: AT };
      },
      getStories: async () =>
        posted.map((story, id) => ({
          gid: String(id),
          created_at: AT,
          ...(typeof story === "string" ? { text: story } : (story as object)),
        })),
    }),
  }),
  "azure-devops": (posted) => ({
    key: "4211",
    client: withApi(new AzureDevOpsTaskTrackerClient("org", "pat", "Proj"), "azureClient", {
      addComment: async (_id: number, html: string) => {
        posted.push(html);
        return { id: 1, createdDate: AT };
      },
      getComments: async () => posted.map((text, id) => ({ id, text, createdDate: AT })),
    }),
  }),
};

/** A reply below a quote of the plan, in the format each tracker stores. */
function quotedReply(tracker: string): unknown {
  const plan = formatPlanApprovalMarkdown(PLAN);
  const html = `<blockquote><p>${plan}</p></blockquote><p>Use Postgres instead</p>`;
  if (tracker === "azure-devops") return html;
  // Asana's plain text does not mark the quote.
  if (tracker === "asana") {
    return { text: `${plan}\nUse Postgres instead`, html_text: `<body>${html}</body>` };
  }
  if (tracker === "jira") {
    const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
    return {
      type: "doc",
      version: 1,
      content: [
        { type: "blockquote", content: [paragraph(plan)] },
        paragraph("Use Postgres instead"),
      ],
    };
  }
  return `${plan.replace(/^/gm, "> ")}\n\nUse Postgres instead`;
}

const POSTED = Date.parse(AT) - 1;
const OBJECTION = "No, please do not start yet";

const adf = (...content: object[]) => ({ type: "doc", version: 1, content });
const adfText = (text: string, ...marks: string[]) => ({
  type: "paragraph",
  content: [{ type: "text", text, marks: marks.map((type) => ({ type })) }],
});
const asana = (text: string, html: string) => ({ text, html_text: `<body>${html}</body>` });

const markdownAnswers = {
  quoted: [`> approve\n\n${OBJECTION}`],
  struck: ["~~approve~~", `~~approve~~\n${OBJECTION}`],
  approved: ["approve\n\nKeep ~~the~~ flag"],
};

/** Stored comments that quote an approval, strike one out, or really approve. */
const answers: Record<string, { quoted: unknown[]; struck: unknown[]; approved: unknown[] }> = {
  linear: markdownAnswers,
  github: markdownAnswers,
  gitlab: markdownAnswers,
  trello: markdownAnswers,
  jira: {
    quoted: [adf({ type: "blockquote", content: [adfText("approve")] }, adfText(OBJECTION))],
    struck: [adf(adfText("approve", "strike")), adf(adfText("approve", "strike", "strong"))],
    approved: [adf(adfText("approve", "strong"), adfText("Keep ~~the~~ flag"))],
  },
  asana: {
    quoted: [
      asana(`approve\n${OBJECTION}`, `<blockquote>approve</blockquote>${OBJECTION}`),
      asana(`approve\n${OBJECTION}`, `<blockquote>approve\n</blockquote>\n${OBJECTION}`),
    ],
    struck: [
      asana("approve", "<s>approve</s>"),
      asana(`approve\n${OBJECTION}`, `<strong><s>approve</s></strong>\n${OBJECTION}`),
    ],
    // Asana breaks lines with newlines, not tags.
    approved: [asana("approve\n\nKeep the flag", "approve\n\nKeep <s>the</s> flag")],
  },
  "azure-devops": {
    quoted: [
      `<blockquote>approve</blockquote>${OBJECTION}`,
      `<blockquote><div>approve</div></blockquote><div>${OBJECTION}</div>`,
    ],
    struck: [
      "<div><s>approve</s></div>",
      "<div><strike>approve</strike></div>",
      "<del><p>approve</p></del>",
      '<div><span style="text-decoration:line-through">approve</span></div>',
    ],
    approved: ["<div>approve</div><div><br></div><div>Keep <s>the</s> flag</div>"],
  },
};

describe.each(Object.entries(fixtures))("%s", (name, fixture) => {
  test("leaves the plan out of the human comments and finds it as the open marker", async () => {
    const posted: unknown[] = [];
    const { client, key } = fixture(posted);
    expect(await client.hasIncompleteImplementationMarker(key)).toBe(false);
    const body = formatPlanApprovalMarkdown(PLAN);
    // Answers are compared with the tracker's own time.
    expect(await client.postComment(key, { format: "markdown", body })).toBe(AT);
    expect(posted).toHaveLength(1);
    expect(await client.getComments(key)).toEqual([]);
    expect(await client.hasIncompleteImplementationMarker(key)).toBe(true);
  });

  test("keeps a person's reply that quotes the whole plan", async () => {
    const posted: unknown[] = [quotedReply(name)];
    const { client, key } = fixture(posted);
    const comments = await client.getComments(key);
    expect(comments).toHaveLength(1);
    expect(JSON.stringify(comments[0])).toContain("Use Postgres instead");
    expect(await client.hasIncompleteImplementationMarker(key)).toBe(false);
  });

  const readAnswer = async (stored: unknown) => {
    const { client, key } = fixture([stored]);
    return readPlanAnswer(await client.getComments(key), POSTED);
  };

  test.each(answers[name]!.quoted)("a quoted approval is feedback: %j", async (stored) => {
    expect((await readAnswer(stored)).kind).toBe("feedback");
  });

  test.each(answers[name]!.struck)("a struck-out approval is feedback: %j", async (stored) => {
    expect((await readAnswer(stored)).kind).toBe("feedback");
  });

  test.each(answers[name]!.approved)("an approval keeps its instructions: %j", async (stored) => {
    expect(await readAnswer(stored)).toMatchObject({
      kind: "approved",
      instructions: "Keep ~~the~~ flag",
    });
  });
});
