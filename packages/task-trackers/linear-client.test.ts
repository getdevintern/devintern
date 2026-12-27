import { afterEach, describe, expect, test } from "bun:test";
import { LinearClient } from "./src/clients/linear.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

type GraphQLCall = { query: string; variables?: Record<string, unknown> };

function mockGraphQL(handler: (call: GraphQLCall) => unknown): GraphQLCall[] {
  const calls: GraphQLCall[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const call = JSON.parse(String(init?.body)) as GraphQLCall;
    calls.push(call);
    return new Response(JSON.stringify({ data: handler(call) }), { status: 200 });
  }) as typeof fetch;
  return calls;
}

const issueNode = {
  id: "uuid-1",
  identifier: "ENG-42",
  url: "https://linear.app/acme/issue/ENG-42",
  title: "Fix login bug",
  description: "Steps to reproduce...",
  priority: 2,
  priorityLabel: "High",
  estimate: 3,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  state: { id: "state-1", name: "Todo", type: "unstarted" },
  assignee: { name: "Ada" },
  creator: { name: "Grace" },
  team: { id: "team-1", key: "ENG" },
  labels: { nodes: [{ name: "bug" }] },
  attachments: {
    nodes: [
      { id: "att-1", title: "screenshot.png", url: "https://uploads.linear.app/x/screenshot.png" },
    ],
  },
};

describe("LinearClient.getIssueByIdentifier", () => {
  test("looks up the issue by id instead of IssueFilter.identifier", async () => {
    const calls = mockGraphQL(() => ({ issue: issueNode }));

    const client = new LinearClient({ apiKey: "key" });
    await client.getIssueByIdentifier("ENG-42");

    expect(calls[0]?.query).toMatch(/issue\(id:\s*\$id\)/);
    expect(calls[0]?.query).not.toMatch(/filter:\s*\{\s*identifier/);
    expect(calls[0]?.variables).toEqual({ id: "ENG-42" });
  });

  test("returns normalized issue detail with flattened labels and attachments", async () => {
    mockGraphQL(() => ({ issue: issueNode }));

    const client = new LinearClient({ apiKey: "key" });
    const issue = await client.getIssueByIdentifier("ENG-42");

    expect(issue?.identifier).toBe("ENG-42");
    expect(issue?.title).toBe("Fix login bug");
    expect(issue?.state?.name).toBe("Todo");
    expect(issue?.labels).toEqual([{ name: "bug" }]);
    expect(issue?.attachments[0]?.url).toContain("uploads.linear.app");
  });

  test("returns undefined when no issue matches", async () => {
    mockGraphQL(() => ({ issue: null }));

    const client = new LinearClient({ apiKey: "key" });
    expect(await client.getIssueByIdentifier("ENG-999")).toBeUndefined();
  });

  test("returns undefined when Linear reports the issue is missing", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ errors: [{ message: "Entity not found: Issue" }] }), {
        status: 200,
      })) as typeof fetch;

    const client = new LinearClient({ apiKey: "key" });
    expect(await client.getIssueByIdentifier("ENG-999")).toBeUndefined();
  });
});

describe("LinearClient endpoint override", () => {
  test("constructor baseUrl is used for GraphQL requests", async () => {
    let requested: string | undefined;
    globalThis.fetch = (async (url: unknown) => {
      requested = String(url);
      return new Response(JSON.stringify({ data: { issue: null } }), { status: 200 });
    }) as typeof fetch;

    const client = new LinearClient({ apiKey: "key", baseUrl: "http://127.0.0.1:1/graphql" });
    await client.getIssueByIdentifier("ENG-1");
    expect(requested).toBe("http://127.0.0.1:1/graphql");
  });

  test("LINEAR_API_URL overrides the default GraphQL endpoint", async () => {
    const previous = process.env.LINEAR_API_URL;
    process.env.LINEAR_API_URL = "http://127.0.0.1:1/graphql";
    try {
      let requested: string | undefined;
      globalThis.fetch = (async (url: unknown) => {
        requested = String(url);
        return new Response(JSON.stringify({ data: { issue: null } }), { status: 200 });
      }) as typeof fetch;

      const client = new LinearClient({ apiKey: "key" });
      await client.getIssueByIdentifier("ENG-1");
      expect(requested).toBe("http://127.0.0.1:1/graphql");
    } finally {
      if (previous === undefined) {
        delete process.env.LINEAR_API_URL;
      } else {
        process.env.LINEAR_API_URL = previous;
      }
    }
  });
});

describe("LinearClient.getIssueIdByIdentifier", () => {
  test("resolves a UUID via issue(id:) and caches the identifier", async () => {
    const calls = mockGraphQL(() => ({
      issue: { id: "uuid-1", identifier: "ENG-42" },
    }));

    const client = new LinearClient({ apiKey: "key" });
    expect(await client.getIssueIdByIdentifier("ENG-42")).toBe("uuid-1");
    expect(await client.getIssueIdByIdentifier("ENG-42")).toBe("uuid-1");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toMatch(/issue\(id:\s*\$id\)/);
    expect(calls[0]?.variables).toEqual({ id: "ENG-42" });
  });

  test("returns undefined when the issue does not exist", async () => {
    mockGraphQL(() => ({ issue: null }));

    const client = new LinearClient({ apiKey: "key" });
    expect(await client.getIssueIdByIdentifier("ENG-999")).toBeUndefined();
  });
});

describe("LinearClient.searchIssues", () => {
  test("passes JSON query through as IssueFilter", async () => {
    const calls = mockGraphQL(() => ({ issues: { nodes: [issueNode] } }));

    const client = new LinearClient({ apiKey: "key" });
    const result = await client.searchIssues('{"state":{"name":{"eq":"Todo"}}}');

    expect(calls[0]?.variables?.filter).toEqual({ state: { name: { eq: "Todo" } } });
    expect(result.total).toBe(1);
    expect(result.issues[0]?.identifier).toBe("ENG-42");
  });

  test("wraps plain text query in a title filter", async () => {
    const calls = mockGraphQL(() => ({ issues: { nodes: [] } }));

    const client = new LinearClient({ apiKey: "key" });
    await client.searchIssues("login bug");

    expect(calls[0]?.variables?.filter).toEqual({
      title: { containsIgnoreCase: "login bug" },
    });
  });

  test("throws a descriptive error on invalid filter JSON", async () => {
    mockGraphQL(() => ({ issues: { nodes: [] } }));

    const client = new LinearClient({ apiKey: "key" });
    await expect(client.searchIssues('{"state":')).rejects.toThrow(
      "Invalid Linear IssueFilter JSON",
    );
  });
});

describe("LinearClient labels", () => {
  test("getLabels paginates with after cursor until exhausted", async () => {
    const calls = mockGraphQL((call) => {
      if (call.variables?.after) {
        return {
          team: {
            labels: {
              nodes: [{ id: "lab-2", name: "backend" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
      }
      return {
        team: {
          labels: {
            nodes: [{ id: "lab-1", name: "bug" }],
            pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
          },
        },
      };
    });

    const client = new LinearClient({ apiKey: "key" });
    const result = await client.getLabels("team-1");

    expect(result).toEqual({
      labels: [
        { id: "lab-1", name: "bug" },
        { id: "lab-2", name: "backend" },
      ],
      truncated: false,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.variables).toMatchObject({ teamId: "team-1", first: 100, after: null });
    expect(calls[1]?.variables).toMatchObject({ teamId: "team-1", after: "cursor-1" });
  });

  test("getLabels sets truncated when soft cap stops paging", async () => {
    mockGraphQL(() => ({
      team: {
        labels: {
          nodes: Array.from({ length: 100 }, (_, i) => ({ id: `lab-${i}`, name: `n-${i}` })),
          pageInfo: { hasNextPage: true, endCursor: "cursor-more" },
        },
      },
    }));

    const client = new LinearClient({ apiKey: "key" });
    const result = await client.getLabels("team-1", 100);
    expect(result.labels).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  test("getLabels sets truncated when a page overshoots the soft cap", async () => {
    mockGraphQL(() => ({
      team: {
        labels: {
          // More nodes than `first` (50) — still must report truncated after slice.
          nodes: Array.from({ length: 80 }, (_, i) => ({ id: `lab-${i}`, name: `n-${i}` })),
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    }));

    const client = new LinearClient({ apiKey: "key" });
    const result = await client.getLabels("team-1", 50);
    expect(result.labels).toHaveLength(50);
    expect(result.truncated).toBe(true);
    expect(result.labels[49]?.id).toBe("lab-49");
  });

  test("setIssueLabels sends labelIds via IssueUpdate", async () => {
    const calls = mockGraphQL(() => ({ issueUpdate: { success: true } }));

    const client = new LinearClient({ apiKey: "key" });
    await client.setIssueLabels("uuid-1", ["lab-1", "lab-2"]);

    expect(calls[0]?.variables).toEqual({
      id: "uuid-1",
      input: { labelIds: ["lab-1", "lab-2"] },
    });
  });
});

describe("LinearClient comments and state", () => {
  test("createComment sends CommentCreate mutation and returns id", async () => {
    const calls = mockGraphQL((call) => {
      if (call.query.includes("CommentCreate")) {
        return { commentCreate: { success: true, comment: { id: "comment-1" } } };
      }
      throw new Error("unexpected query");
    });

    const client = new LinearClient({ apiKey: "key" });
    const id = await client.createComment("uuid-1", "Hello **world**");

    expect(id).toBe("comment-1");
    expect(calls[0]?.variables?.input).toEqual({ issueId: "uuid-1", body: "Hello **world**" });
  });

  test("updateComment throws when unsuccessful", async () => {
    mockGraphQL(() => ({ commentUpdate: { success: false } }));

    const client = new LinearClient({ apiKey: "key" });
    await expect(client.updateComment("comment-1", "new body")).rejects.toThrow(
      "Failed to update Linear comment",
    );
  });

  test("getWorkflowStates caches per team", async () => {
    const calls = mockGraphQL(() => ({
      team: { states: { nodes: [{ id: "s1", name: "Todo", type: "unstarted" }] } },
    }));

    const client = new LinearClient({ apiKey: "key" });
    await client.getWorkflowStates("team-1");
    const states = await client.getWorkflowStates("team-1");

    expect(states[0]?.name).toBe("Todo");
    expect(calls.length).toBe(1);
  });

  test("updateIssueState sends stateId patch", async () => {
    const calls = mockGraphQL(() => ({ issueUpdate: { success: true } }));

    const client = new LinearClient({ apiKey: "key" });
    await client.updateIssueState("uuid-1", "state-2");

    expect(calls[0]?.variables?.input).toEqual({ stateId: "state-2" });
  });

  test("updateIssueEstimate sends estimate patch", async () => {
    const calls = mockGraphQL(() => ({ issueUpdate: { success: true } }));

    const client = new LinearClient({ apiKey: "key" });
    await client.updateIssueEstimate("uuid-1", 5);

    expect(calls[0]?.variables?.input).toEqual({ estimate: 5 });
  });

  test("getIssueComments sorts oldest first", async () => {
    mockGraphQL(() => ({
      issue: {
        comments: {
          nodes: [
            {
              id: "c2",
              body: "later",
              createdAt: "2026-01-02T00:00:00.000Z",
              updatedAt: "2026-01-02T00:00:00.000Z",
            },
            {
              id: "c1",
              body: "earlier",
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      },
    }));

    const client = new LinearClient({ apiKey: "key" });
    const comments = await client.getIssueComments("uuid-1");

    expect(comments.map((c) => c.id)).toEqual(["c1", "c2"]);
  });
});

describe("LinearClient network failures (DEVINTERN-1E)", () => {
  const originalRetries = process.env.DEVINTERN_FETCH_MAX_RETRIES;

  afterEach(() => {
    if (originalRetries === undefined) delete process.env.DEVINTERN_FETCH_MAX_RETRIES;
    else process.env.DEVINTERN_FETCH_MAX_RETRIES = originalRetries;
  });

  /** Fail the first `failures` calls the way Bun reports an unreachable host. */
  function flakyFetch(failures: number) {
    const state = { calls: 0 };
    const fetchImpl = (async () => {
      state.calls++;
      if (state.calls <= failures) {
        throw new TypeError("Unable to connect. Is the computer able to access the url?");
      }
      return new Response(JSON.stringify({ data: { teams: { nodes: [] } } }), { status: 200 });
    }) as unknown as typeof fetch;
    return { state, client: new LinearClient({ apiKey: "key", fetchImpl }) };
  }

  test("retries a query after a transient connection failure", async () => {
    process.env.DEVINTERN_FETCH_MAX_RETRIES = "1";
    const { state, client } = flakyFetch(1);

    expect(await client.getTeams()).toEqual([]);
    expect(state.calls).toBe(2);
  });

  test("keeps an exhausted connection failure out of error tracking", async () => {
    process.env.DEVINTERN_FETCH_MAX_RETRIES = "0";
    const { client } = flakyFetch(Infinity);

    await expect(client.getTeams()).rejects.toMatchObject({ reportToErrorTracking: false });
  });

  test("sends a mutation once so a retry cannot duplicate the write", async () => {
    process.env.DEVINTERN_FETCH_MAX_RETRIES = "3";
    const { state, client } = flakyFetch(Infinity);

    await expect(client.createComment("uuid-1", "hi")).rejects.toMatchObject({
      reportToErrorTracking: false,
    });
    expect(state.calls).toBe(1);
  });
});

describe("LinearClient HTTP errors (DEVINTERN-1M)", () => {
  function failWith(status: number, body: string | null): Promise<unknown> {
    const fetchImpl = (async () => new Response(body, { status })) as unknown as typeof fetch;
    return new LinearClient({
      apiKey: "key",
      baseUrl: "https://api.linear.app/graphql",
      fetchImpl,
    })
      .getTeams()
      .then(
        () => {
          throw new Error("expected getTeams to reject");
        },
        (error: unknown) => error,
      );
  }

  test.each([null, "", " \n"])(
    "an empty 403 (%j) says a proxy or firewall probably blocked Linear",
    async (body) => {
      const error = await failWith(403, body);

      expect(error).toMatchObject({
        message:
          "Linear API error (403): empty response body, so a proxy or firewall probably blocked " +
          "the request before it reached Linear. Allow api.linear.app in your network settings " +
          "and check HTTPS_PROXY",
      });
      // Still reported: an empty 403 is not proof that the environment is at fault.
      expect(error).not.toHaveProperty("reportToErrorTracking");
    },
  );

  test("a 403 that Linear explains keeps its body and does not blame the network", async () => {
    const body = '{"errors":[{"message":"Forbidden"}]}';

    expect(await failWith(403, body)).toMatchObject({
      message: `Linear API error (403): ${body}`,
    });
  });

  test("another empty error response is named without guessing the cause", async () => {
    expect(await failWith(401, null)).toMatchObject({
      message: "Linear API error (401): empty response body",
    });
  });
});
