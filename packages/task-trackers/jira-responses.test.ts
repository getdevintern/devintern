import { describe, expect, spyOn, test } from "bun:test";
import { JiraClient } from "./src/clients/jira.ts";
import { extractLinkedResources, getRelatedWorkItems } from "./src/jira/issue-utils.ts";
import type { JiraIssue } from "./src/jira/types.ts";
import { findEstimationComment } from "./src/clients/jira-estimation.ts";
import {
  parseJiraComments,
  parseJiraIssue,
  parseJiraIssueTypes,
  parseJiraProjects,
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

  describe.each([
    ["type.name is a number", { name: 5 }, {}],
    ["type.name is an object", { name: {} }, {}],
    ["the linked key is a number", {}, { key: 5 }],
    ["the linked fields are a string", {}, { fields: "broken" }],
  ])("a link where %s", (_label, typePatch, issuePatch) => {
    const type = { name: "Blocks", inward: "is blocked by", outward: "blocks", ...typePatch };
    const valid = { key: "A-3", fields: { summary: "Valid" } };
    const linked = { key: "A-2", fields: { summary: "Linked" }, ...issuePatch };
    const parse = (side: "inwardIssue" | "outwardIssue") => {
      const other = side === "inwardIssue" ? "outwardIssue" : "inwardIssue";
      return parseJiraIssue({
        key: "A-1",
        fields: { issuelinks: [{ type, [side]: linked, [other]: valid }] },
      }) as JiraIssue;
    };

    test.each(["inwardIssue", "outwardIssue"] as const)("survives as %s", async (side) => {
      const link = parse(side).fields.issuelinks[0];
      expect(link?.type?.inward).toBe("is blocked by");
      expect(link?.type?.outward).toBe("blocks");
      expect(link?.[side]).toBeDefined();

      const resources = extractLinkedResources(parse(side));
      expect(resources.map((resource) => resource.issueKey)).toContain("A-3");

      const related = await getRelatedWorkItems(parse(side), async (key) => {
        return { key, fields: {} } as unknown as JiraIssue;
      });
      // Without a usable key there is nothing to fetch for that side.
      expect(related.map((item) => item.key).sort()).toEqual(
        "key" in issuePatch ? ["A-3"] : ["A-2", "A-3"],
      );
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
    ).toMatchObject({
      issues: [{ key: "A-1" }, { key: "A-2" }] as unknown as ReturnType<
        typeof parseJiraSearchResponse
      >["issues"],
      total: 4,
    });
    expect(parseJiraSearchResponse({ issues: null, total: null })).toEqual({
      issues: [],
      total: 0,
      received: { count: 0, total: null },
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

describe("Jira optional metadata", () => {
  test("projects keep a null or absent projectTypeKey", () => {
    expect(
      parseJiraProjects({
        values: [
          { id: "1", key: "A", name: "A", projectTypeKey: null },
          { id: "2", key: "B", name: "B" },
        ],
      }),
    ).toStrictEqual([
      { id: "1", key: "A", name: "A", projectTypeKey: null },
      { id: "2", key: "B", name: "B" },
    ]);
  });

  test("issue types keep a null description", () => {
    expect(
      parseJiraIssueTypes({
        issueTypes: [{ id: "1", name: "Bug", description: null, subtask: false }],
      }),
    ).toStrictEqual([{ id: "1", name: "Bug", description: null, subtask: false }]);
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

describe("JiraClient.getIssueDetails description", () => {
  const url = "/rest/api/3/issue/ACME-1?fields=summary,description,issuetype,status";
  const paragraph = { type: "paragraph", content: [{ type: "text", text: "hi" }] };

  test.each([
    ["an object without a root type", { content: [paragraph] }, "hi"],
    ["a bare node list", [paragraph], "hi"],
    ["null", null, ""],
  ])("%s", async (_name, description, expected) => {
    const { client } = clientReturning({ [url]: { key: "ACME-1", fields: { description } } });
    expect((await client.getIssueDetails("ACME-1")).description).toBe(expected);
  });
});

describe("JiraClient.searchIssues verbose log", () => {
  test.each([
    ["without a total", { issues: [{ key: "A-1", fields: {} }], isLast: true }, "undefined"],
    ["with a total", { issues: [{ key: "A-1", fields: {} }], total: 7 }, "7"],
  ])("prints the total as received %s", async (_name, response, total) => {
    const client = new JiraClient({
      baseUrl: "https://acme.atlassian.net",
      email: "user@example.com",
      apiToken: "t",
      verbose: true,
    });
    client.jiraApiCall = async () => response;
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await client.searchIssues("project = A");
      expect(log).toHaveBeenCalledWith(`🔍 Found 1 issues (${total} total)`);
    } finally {
      log.mockRestore();
    }
  });
});
