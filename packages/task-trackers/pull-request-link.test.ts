import { afterEach, describe, expect, test } from "bun:test";
import { AsanaClient } from "./src/clients/asana.ts";
import { AzureDevOpsClient } from "./src/clients/azure-devops.ts";
import { GitHubClient } from "./src/clients/github.ts";
import { GitLabClient } from "./src/clients/gitlab.ts";
import { JiraClient } from "./src/clients/jira.ts";
import { mentionsUrl, referencesIssue } from "./src/clients/pull-request-link.ts";
import { TrelloClient } from "./src/clients/trello.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

interface Sent {
  method: string;
  url: URL;
  body: unknown;
}

/** JSON, or the form encoding Trello writes use. */
function parseBody(text: string): unknown {
  return /^[[{]/.test(text) ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
}

/** Stub `fetch` with `answer`; returns every request that was sent. */
function stubFetch(answer: (request: Sent) => unknown): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const raw = init?.body;
    const request: Sent = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      body: raw ? parseBody(Buffer.from(raw as string).toString("utf8")) : undefined,
    };
    sent.push(request);
    const result = answer(request);
    return result instanceof Response ? result : Response.json(result);
  }) as typeof fetch;
  return sent;
}

const writes = (sent: Sent[]) => sent.filter((request) => request.method !== "GET");

const PR = {
  url: "https://github.com/acme/app/pull/5",
  title: "PR #5: [ENG-1] Add export",
};
const COMMENT = `🔗 Pull request linked by DevIntern\n\n${PR.title}\n${PR.url}`;

describe("Jira", () => {
  test("upserts a remote link keyed by the pull request URL", async () => {
    const sent = stubFetch(() => ({ id: 1 }));
    const client = new JiraClient("https://acme.atlassian.net", "a@example.com", "t");
    await client.linkPullRequest("ENG-1", PR);
    await client.linkPullRequest("ENG-1", PR);

    expect(sent.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /rest/api/3/issue/ENG-1/remotelink",
      "POST /rest/api/3/issue/ENG-1/remotelink",
    ]);
    // Jira updates the link that already has this globalId.
    const body = { globalId: PR.url, object: { url: PR.url, title: PR.title } };
    expect(sent.map((r) => r.body)).toEqual([body, body]);
  });
});

describe("GitHub Issues", () => {
  function github(description: string, existing: Array<{ body: string }> = []) {
    const comments = [...existing];
    const sent = stubFetch(({ method, url, body }) => {
      if (url.pathname === "/repos/acme/app/issues/5") return { number: 5, body: description };
      if (method === "POST") comments.push(body as { body: string });
      const page = Number(url.searchParams.get("page") ?? 1);
      return method === "POST" ? {} : comments.slice((page - 1) * 100, page * 100);
    });
    return { sent, client: new GitHubClient({ token: "t", owner: "acme", repo: "app" }) };
  }

  test("posts one comment, once", async () => {
    const { sent, client } = github("Task 12: Add export");
    await client.linkPullRequest(12, PR);
    await client.linkPullRequest(12, PR);
    expect(writes(sent).map((r) => [r.url.pathname, r.body])).toEqual([
      ["/repos/acme/app/issues/12/comments", { body: COMMENT }],
    ]);
  });

  test("finds an earlier link comment beyond the first page", async () => {
    const older = Array.from({ length: 100 }, () => ({ body: "noise" }));
    const { sent, client } = github("", [...older, { body: `see ${PR.url}` }]);
    await client.linkPullRequest(12, PR);
    expect(writes(sent)).toEqual([]);
  });

  test("posts nothing when the same-repo description references the issue", async () => {
    const { sent, client } = github("Closes #12");
    await client.linkPullRequest(12, PR);
    expect(writes(sent)).toEqual([]);
  });

  test("comments on a pull request of another repository", async () => {
    const { sent, client } = github("Closes #12");
    await client.linkPullRequest(12, { ...PR, url: "https://github.com/acme/web/pull/5" });
    expect(writes(sent)).toHaveLength(1);
  });
});

describe("GitLab Issues", () => {
  const url = "https://gitlab.com/acme/app/-/merge_requests/5";
  const link = { url, title: PR.title };

  function gitlab(description: string, projectPath = "acme/app") {
    const notes: Array<{ body: string }> = [];
    const sent = stubFetch(({ method, url: requested, body }) => {
      if (requested.pathname.endsWith("/merge_requests/5")) return { web_url: url, description };
      if (method === "GET") return notes;
      notes.push(body as { body: string });
      return {};
    });
    return { sent, client: new GitLabClient({ token: "t", projectPath }) };
  }

  test("posts one note, once", async () => {
    const { sent, client } = gitlab("Task 12: Add export");
    await client.linkPullRequest(12, link);
    await client.linkPullRequest(12, link);
    expect(writes(sent).map((r) => [r.url.pathname, r.body])).toEqual([
      [
        "/api/v4/projects/acme%2Fapp/issues/12/notes",
        { body: `🔗 Pull request linked by DevIntern\n\n${link.title}\n${url}` },
      ],
    ]);
  });

  test("posts nothing when the same-project description references the issue", async () => {
    for (const projectPath of ["acme/app", "42"]) {
      const { sent, client } = gitlab("Fixes acme/app#12", projectPath);
      await client.linkPullRequest(12, link);
      expect(writes(sent)).toEqual([]);
    }
  });

  test("comments without looking up a merge request of another project", async () => {
    const { sent, client } = gitlab("Closes #12", "acme/issues");
    await client.linkPullRequest(12, link);
    expect(sent.some((r) => r.url.pathname.includes("merge_requests"))).toBe(false);
    expect(writes(sent)).toHaveLength(1);
  });
});

describe("Trello", () => {
  test("attaches the URL once", async () => {
    const attachments: Array<{ url: string }> = [];
    const sent = stubFetch(({ method }) => {
      if (method === "GET") return attachments;
      attachments.push({ url: PR.url });
      return {};
    });
    const client = new TrelloClient({ apiKey: "k", apiToken: "t" });
    await client.linkPullRequest("abc12345", PR);
    await client.linkPullRequest("abc12345", PR);

    expect(writes(sent).map((r) => [r.url.pathname, r.body])).toEqual([
      ["/1/cards/abc12345/attachments", { url: PR.url, name: PR.title }],
    ]);
  });
});

describe("Asana", () => {
  test("comments the URL once", async () => {
    const stories: unknown[] = [];
    const sent = stubFetch(({ method, body }) => {
      if (method === "GET") return { data: stories };
      const { text } = (body as { data: { text: string } }).data;
      stories.push({ gid: "1", resource_subtype: "comment_added", text, created_at: "2026" });
      return { data: { gid: "1" } };
    });
    const client = new AsanaClient({ apiToken: "t" });
    await client.linkPullRequest("123", PR);
    await client.linkPullRequest("123", PR);

    expect(writes(sent).map((r) => [r.url.pathname, r.body])).toEqual([
      ["/api/1.0/tasks/123/stories", { data: { text: COMMENT } }],
    ]);
  });
});

describe("Azure DevOps", () => {
  function azure() {
    const relations: unknown[] = [];
    const sent = stubFetch(({ method, url, body }) => {
      if (url.pathname.includes("/_apis/git/repositories/")) {
        return { id: "repo-id", project: { id: "project-id" } };
      }
      if (method === "GET") return { relations };
      relations.push((body as Array<{ value: unknown }>)[0]?.value);
      return {};
    });
    const client = new AzureDevOpsClient({
      organization: "acme",
      pat: "t",
      defaultProject: "App",
    });
    return { sent, client };
  }

  test("adds one Hyperlink relation", async () => {
    const { sent, client } = azure();
    await client.linkPullRequest(7, PR);
    await client.linkPullRequest(7, PR);
    expect(writes(sent).map((r) => [r.method, r.url.pathname, r.body])).toEqual([
      [
        "PATCH",
        "/acme/_apis/wit/workitems/7",
        [
          {
            op: "add",
            path: "/relations/-",
            value: { rel: "Hyperlink", url: PR.url, attributes: { comment: PR.title } },
          },
        ],
      ],
    ]);
  });

  test("adds one ArtifactLink for an Azure Repos pull request", async () => {
    const { sent, client } = azure();
    const link = { ...PR, url: "https://dev.azure.com/acme/App/_git/web/pullrequest/5" };
    await client.linkPullRequest(7, link);
    await client.linkPullRequest(7, link);
    expect(writes(sent).map((r) => r.body)).toEqual([
      [
        {
          op: "add",
          path: "/relations/-",
          value: {
            rel: "ArtifactLink",
            url: "vstfs:///Git/PullRequestId/project-id%2Frepo-id%2F5",
            attributes: { name: "Pull Request", comment: PR.title },
          },
        },
      ],
    ]);
  });
});

describe("reference detection", () => {
  const issue = { number: 12, projectPath: "acme/app", projectUrl: "https://github.com/acme/app" };

  test.each([
    "Closes #12",
    "see (#12).",
    "fixes acme/app#12",
    "Resolves https://github.com/acme/app/issues/12",
  ])("%s references the issue", (text) => {
    expect(referencesIssue(text, issue)).toBe(true);
  });

  test.each([
    "#123",
    "other/repo#12",
    "&#12;",
    "`#12`",
    "```\n#12\n```",
    "<!-- #12 -->",
    "https://github.com/acme/app/issues/123",
  ])("%s does not", (text) => {
    expect(referencesIssue(text, issue)).toBe(false);
  });

  test("a longer pull request number is not the same URL", () => {
    expect(mentionsUrl(`${PR.url}0`, PR.url)).toBe(false);
    expect(mentionsUrl(`${PR.url}0 and ${PR.url}.`, PR.url)).toBe(true);
  });
});
