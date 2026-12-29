import { describe, expect, test } from "bun:test";
import { ensureAsanaWebhook } from "./src/clients/asana-webhooks.ts";
import { ensureAzureDevOpsWebhooks } from "./src/clients/azure-devops-webhooks.ts";
import { ensureLinearWebhook } from "./src/clients/linear-webhooks.ts";
import { ensureTrelloWebhook } from "./src/clients/trello-webhooks.ts";

const URL = "https://relay.example/ingest/x/secret";
const OTHER = "https://elsewhere.example/hook";

/** Answers calls in order and records their arguments. */
function script(...answers: unknown[]) {
  const calls: unknown[][] = [];
  const request = async (...args: unknown[]) => {
    calls.push(args);
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer as never;
  };
  return { calls, request };
}

describe("ensureLinearWebhook", () => {
  const page = (nodes: unknown[], endCursor?: string) => ({
    webhooks: { nodes, pageInfo: { hasNextPage: endCursor !== undefined, endCursor } },
  });
  const hook = (id: string, extra = {}) => ({
    id,
    url: URL,
    enabled: true,
    resourceTypes: ["Issue"],
    ...extra,
  });

  test("finds the webhook on a later page and gives it the new secret", async () => {
    const { calls, request } = script(
      page([hook("other", { url: OTHER }), hook("oauth", { url: null })], "c1"),
      page([hook("mine")]),
      { webhookUpdate: { success: true } },
    );
    expect(await ensureLinearWebhook(request, URL, "new")).toEqual({
      ids: ["mine"],
      status: "unchanged",
      duplicateIds: [],
    });
    expect(calls[1]![1]).toEqual({ after: "c1" });
    expect(calls[2]![1]).toEqual({
      id: "mine",
      input: { secret: "new", enabled: true, resourceTypes: ["Issue"] },
    });
  });

  test("prefers an enabled webhook over a disabled one", async () => {
    const { request } = script(page([hook("off", { enabled: false }), hook("on")]), {
      webhookUpdate: { success: true },
    });
    expect(await ensureLinearWebhook(request, URL, "s")).toEqual({
      ids: ["on"],
      status: "unchanged",
      duplicateIds: [],
    });
  });

  test("a refused update fails, because the old secret no longer matches", async () => {
    const { request } = script(page([hook("mine")]), { webhookUpdate: { success: false } });
    await expect(ensureLinearWebhook(request, URL, "s")).rejects.toThrow("(mine)");
  });
});

describe("ensureAsanaWebhook", () => {
  const hook = (gid: string, extra = {}) => ({
    gid,
    active: true,
    target: URL,
    resource: { gid: "p1" },
    ...extra,
  });

  test("reads every page and ignores other targets and projects", async () => {
    const { calls, request } = script({ workspace: { gid: "w1" } });
    const pages = script(
      {
        data: [hook("a", { target: OTHER }), hook("b", { resource: { gid: "p2" } })],
        nextOffset: "n",
      },
      { data: [hook("mine")], nextOffset: undefined },
    );
    expect(await ensureAsanaWebhook({ request, requestPage: pages.request }, "p1", URL)).toEqual({
      ids: ["mine"],
      status: "unchanged",
      duplicateIds: [],
    });
    expect(calls).toHaveLength(1);
    expect(pages.calls).toEqual([
      ["/webhooks?workspace=w1&resource=p1&limit=100"],
      ["/webhooks?workspace=w1&resource=p1&limit=100&offset=n"],
    ]);
  });

  test("a failed lookup creates nothing", async () => {
    const { calls, request } = script({ workspace: { gid: "w1" } });
    const pages = script(new Error("Asana API error (500)"));
    await expect(
      ensureAsanaWebhook({ request, requestPage: pages.request }, "p1", URL),
    ).rejects.toThrow("500");
    expect(calls).toHaveLength(1);
  });
});

describe("ensureTrelloWebhook", () => {
  const hook = (id: string, extra = {}) => ({
    id,
    idModel: "b1",
    callbackURL: URL,
    active: true,
    ...extra,
  });

  test("creates one when only another board or URL has a webhook", async () => {
    const { calls, request } = script(
      [hook("a", { idModel: "b2" }), hook("b", { callbackURL: OTHER })],
      { id: "new" },
    );
    expect(await ensureTrelloWebhook(request, "t/1", URL, "b1")).toEqual({
      ids: ["new"],
      status: "created",
      duplicateIds: [],
    });
    expect(calls[0]).toEqual(["/tokens/t%2F1/webhooks"]);
  });

  test("fails when Trello keeps the webhook disabled", async () => {
    const off = hook("off", { active: false });
    const { request } = script([off], off);
    await expect(ensureTrelloWebhook(request, "t", URL, "b1")).rejects.toThrow("disabled");
  });
});

describe("ensureAzureDevOpsWebhooks", () => {
  const hook = (id: string, eventType: string, extra = {}) => ({
    id,
    eventType,
    publisherInputs: { projectId: "p1" },
    consumerInputs: { url: URL },
    ...extra,
  });

  test("keeps subscriptions on probation or without a status", async () => {
    const { calls, request } = script({
      value: [
        hook("c", "workitem.created"),
        hook("u", "workitem.updated", { status: "onProbation" }),
      ],
    });
    expect(await ensureAzureDevOpsWebhooks(request, "p1", URL)).toEqual({
      ids: ["c", "u"],
      status: "unchanged",
      duplicateIds: [],
    });
    expect(calls).toHaveLength(1);
  });

  test("ignores other projects, URLs and events; a failed cleanup does not fail the repair", async () => {
    const { calls, request } = script(
      {
        value: [
          hook("x", "workitem.created", { publisherInputs: { projectId: "p2" } }),
          hook("y", "workitem.created", { consumerInputs: { url: OTHER } }),
          hook("z", "workitem.deleted"),
          hook("c", "workitem.created"),
          hook("off", "workitem.updated", { status: "disabledByUser" }),
        ],
      },
      { id: "new" },
      new Error("Azure DevOps API error (403)"),
    );
    expect(await ensureAzureDevOpsWebhooks(request, "p1", URL)).toEqual({
      ids: ["c", "new"],
      status: "repaired",
      duplicateIds: [],
    });
    expect(calls[2]).toEqual(["/_apis/hooks/subscriptions/off?api-version=7.0", "DELETE"]);
  });
});
