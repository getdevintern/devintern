import { describe, expect, test } from "bun:test";
import { JiraTaskTrackerClient } from "../src/lib/trackers/jira/jira-task-tracker-client";

function clientReturning(response: unknown) {
  const client = new JiraTaskTrackerClient("https://acme.atlassian.net", "user@example.com", "t");
  client.jiraApiCall = async () => response;
  return client;
}

const fallbacks = {
  summary: "No summary",
  issueType: "Unknown",
  status: "Unknown",
  reporter: "Unknown",
  created: "",
  updated: "",
  labels: [],
  components: [],
  fixVersions: [],
};

describe("Jira issue normalization", () => {
  test("null fields fall back", async () => {
    const client = clientReturning({
      issues: [
        {
          key: "ACME-1",
          fields: {
            summary: null,
            issuetype: null,
            status: null,
            priority: null,
            assignee: null,
            reporter: null,
            created: null,
            updated: null,
            labels: null,
            components: null,
            fixVersions: null,
          },
        },
      ],
      total: 1,
    });
    const { tasks } = await client.searchTasks("project = ACME");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ key: "ACME-1", ...fallbacks });
    expect(tasks[0].priority).toBeUndefined();
    expect(tasks[0].assignee).toBeUndefined();
  });

  test("missing fields fall back", async () => {
    const client = clientReturning({ issues: [{ fields: {} }], total: 1 });
    const { tasks } = await client.searchTasks("project = ACME");
    expect(tasks[0]).toMatchObject({ key: "Unknown", ...fallbacks });
  });

  test("one malformed field or issue does not discard the rest", async () => {
    const client = clientReturning({
      issues: [
        null,
        {
          key: "ACME-2",
          fields: {
            summary: "Login",
            status: "broken",
            updated: "2026-12-01",
            labels: ["api", 4],
            components: [{ name: "auth" }, null, { name: 5 }],
            fixVersions: "broken",
          },
        },
      ],
      total: 2,
    });
    const { tasks, total } = await client.searchTasks("project = ACME");
    expect(total).toBe(2);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      key: "ACME-2",
      summary: "Login",
      status: "Unknown",
      updated: "2026-12-01",
      labels: ["api"],
      components: ["auth", "Unknown", "Unknown"],
      fixVersions: [],
    });
  });
});

describe("Jira estimation comment", () => {
  test("agent list items reach the ADF as received", async () => {
    const client = new JiraTaskTrackerClient("https://acme.atlassian.net", "user@example.com", "t");
    let body: unknown;
    client.jiraApiCall = async (_method, _url, sent) => {
      body = sent;
      return {};
    };
    await client.postEstimationComment("ACME-1", {
      storyPoints: 3,
      confidence: "high",
      implementationConfidence: 7,
      reasoning: "small",
      risks: [{ description: "db migration" }, "downtime"],
      unclearAreas: [5],
      summary: "",
    });
    const item = (text: unknown) => ({
      type: "listItem",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
    expect(body).toMatchObject({
      body: {
        content: expect.arrayContaining([
          {
            type: "bulletList",
            content: [item({ description: "db migration" }), item("downtime")],
          },
          { type: "bulletList", content: [item(5)] },
        ]),
      },
    });
  });
});
