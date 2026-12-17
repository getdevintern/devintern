import { describe, expect, test } from "bun:test";
import { JiraClient } from "./src/clients/jira.ts";
import { findEstimationComment } from "./src/clients/jira-estimation.ts";
import {
  parseJiraComments,
  parseJiraIssue,
  parseJiraSearchResponse,
} from "./src/clients/jira-responses.ts";

function clientReturning(responses: Record<string, unknown>) {
  const client = new JiraClient("https://acme.atlassian.net", "user@example.com", "token");
  const posted: unknown[] = [];
  client.jiraApiCall = async (method, url, body) => {
    if (method === "POST") {
      posted.push(body);
      return null;
    }
    return responses[url];
  };
  return { client, posted };
}

describe("parseJiraIssue", () => {
  test("keeps null fields, unknown fields and key order as received", () => {
    const issue = {
      id: "1",
      key: "ACME-1",
      fields: {
        customfield_10001: "https://example.com",
        summary: null,
        description: null,
        assignee: null,
        priority: null,
        labels: null,
        status: { name: "To Do", statusCategory: { key: "new" } },
      },
      renderedFields: { description: null },
    };
    expect(JSON.stringify(parseJiraIssue(issue))).toBe(JSON.stringify(issue));
  });

  test("leaves missing fields missing", () => {
    expect(JSON.stringify(parseJiraIssue({ key: "ACME-1", fields: {} }))).toBe(
      '{"key":"ACME-1","fields":{}}',
    );
  });

  test("drops only the malformed fields", () => {
    const issue = parseJiraIssue({
      key: "ACME-1",
      fields: {
        summary: "Login",
        status: "broken",
        priority: { name: 3 },
        labels: ["ok", 7, "also-ok"],
        components: [{ name: "api" }, null, { id: "2", name: 9 }],
        issuelinks: "broken",
      },
    });
    expect(issue?.fields as unknown).toEqual({
      summary: "Login",
      labels: ["ok", "also-ok"],
      components: [{ name: "api" }, null, { id: "2" }],
    });
  });

  test("skips non-object attachments and links, and drops only their malformed keys", () => {
    const issue = parseJiraIssue({
      fields: {
        attachment: [null, { id: "1", filename: 5, size: 12 }, "x"],
        issuelinks: [null, { id: "2", inwardIssue: "broken", outwardIssue: { key: "A-2" } }],
      },
    });
    expect(issue?.fields as unknown).toEqual({
      attachment: [{ id: "1", size: 12 }],
      issuelinks: [{ id: "2", outwardIssue: { key: "A-2" } }],
    });
  });

  test("returns null for a payload that is not an object", () => {
    expect(parseJiraIssue(null)).toBeNull();
    expect(parseJiraIssue("oops")).toBeNull();
  });
});

describe("Jira list parsing", () => {
  test("search keeps the valid issues of a mixed page", () => {
    expect(
      parseJiraSearchResponse({ issues: [{ key: "A-1" }, null, "x", { key: "A-2" }], total: 4 }),
    ).toEqual({
      issues: [{ key: "A-1" }, { key: "A-2" }] as unknown as ReturnType<
        typeof parseJiraSearchResponse
      >["issues"],
      total: 4,
    });
    expect(parseJiraSearchResponse({ issues: null, total: null })).toEqual({
      issues: [],
      total: 0,
    });
  });

  test("comments fall back per field and skip non-objects", () => {
    expect(
      parseJiraComments({
        comments: [null, { id: "1", author: null, renderedBody: null, body: "hi", created: 5 }],
      }),
    ).toEqual([
      {
        id: "1",
        author: { displayName: "" },
        renderedBody: undefined,
        body: "hi",
        created: "",
        updated: "",
      },
    ]);
  });
});

describe("Jira comments without a body", () => {
  const response = {
    comments: [
      {
        id: "1",
        renderedBody: "Automated Story Points Estimation",
        created: "a",
        updated: "b",
      },
    ],
  };

  test("are kept by parseJiraComments", () => {
    expect(parseJiraComments(response)).toEqual([
      {
        id: "1",
        renderedBody: "Automated Story Points Estimation",
        author: { displayName: "" },
        created: "a",
        updated: "b",
      },
    ]);
  });

  test("are found by findEstimationComment", async () => {
    const { client } = clientReturning({
      "/rest/api/3/issue/ACME-1/comment?expand=renderedBody": response,
    });
    expect(await findEstimationComment(client, "ACME-1")).toEqual({
      commentId: "1",
      created: "a",
      updated: "b",
    });
  });
});

describe("JiraClient.transitionIssue", () => {
  const url = "/rest/api/3/issue/ACME-1/transitions";

  test("matches a valid transition among malformed ones", async () => {
    const { client, posted } = clientReturning({
      [url]: {
        transitions: [
          null,
          { id: "1" },
          { id: "2", to: null },
          { id: "3", to: { name: null } },
          { id: "4", to: { name: "Done" } },
        ],
      },
    });
    await client.transitionIssue("ACME-1", "done");
    expect(posted).toEqual([{ transition: { id: "4" } }]);
  });

  test("lists only the valid statuses when none matches", async () => {
    const { client } = clientReturning({
      [url]: {
        transitions: [
          { id: "1", to: {} },
          { id: "2", to: { name: "Review" } },
        ],
      },
    });
    await expect(client.transitionIssue("ACME-1", "Done")).rejects.toThrow(
      'Status "Done" not available for ACME-1. Available: Review',
    );
  });

  test("rejects a response without a transitions list", async () => {
    const { client } = clientReturning({ [url]: {} });
    await expect(client.transitionIssue("ACME-1", "Done")).rejects.toThrow(
      "Unexpected Jira transitions response for ACME-1",
    );
  });
});
