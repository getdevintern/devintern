import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { AuthorLookupError } from "../src/lib/review/author-gate";
import { classifyWebhookError } from "../src/lib/webhook/webhook-errors";
import { forkHeadRepoName } from "../src/lib/review/fork-head";
import { keepAuthorizedComments, refuseForkReview } from "../src/lib/webhook/review-guards";
import { FEEDBACK_REPLY_MARKER } from "../src/lib/review/feedback-outcomes";
import { noteAuthorMayTrigger } from "../src/lib/webhook/gitlab-webhook";
import type { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import type { PullRequestReviewEvent } from "../src/types/github-webhooks";
import type { AgentPr } from "../src/lib/state/worker-state";

function event(head: unknown, base: unknown): PullRequestReviewEvent {
  return {
    repository: { full_name: "acme/widgets" },
    pull_request: { number: 7, head: { ref: "main", repo: head }, base: { repo: base } },
  } as unknown as PullRequestReviewEvent;
}

function client(access: Record<string, boolean | Error>) {
  const posted: string[] = [];
  const stub = {
    postPullRequestComment: async (_o: string, _r: string, _n: number, body: string) => {
      posted.push(body);
    },
    userHasPushAccessOrThrow: async (_o: string, _r: string, login: string) => {
      const v = access[login];
      if (v instanceof Error) throw v;
      return v ?? false;
    },
  } as unknown as GitHubReviewsClient;
  return { stub, posted };
}

describe("fork detection", () => {
  test("only a null head repo or a different slug is a fork", () => {
    expect(forkHeadRepoName(undefined, "acme/widgets")).toBeUndefined();
    expect(forkHeadRepoName({ full_name: "ACME/Widgets" }, "acme/widgets")).toBeUndefined();
    expect(forkHeadRepoName(null, "acme/widgets")).toBe("an unavailable fork");
    expect(forkHeadRepoName({ full_name: "x/widgets" }, "acme/widgets")).toBe("x/widgets");
  });
});

describe("refuseForkReview", () => {
  test("refuses a fork once with a comment", async () => {
    const { stub, posted } = client({});
    const refused = await refuseForkReview(
      stub,
      event({ full_name: "x/widgets" }, { full_name: "acme/widgets" }),
    );
    expect(refused).toBe(true);
    expect(posted).toHaveLength(1);
  });

  test("minimal payloads without head or base repo are not refused", async () => {
    const { stub, posted } = client({});
    expect(await refuseForkReview(stub, event(undefined, undefined))).toBe(false);
    expect(posted).toEqual([]);
  });
});

const PR = { owner: "acme", repo: "widgets", prNumber: 7 };

describe("keepAuthorizedComments", () => {
  const comments = [
    { id: 1, user: { login: "writer" } },
    { id: 2, user: { login: "outsider" } },
    { id: 3, user: { login: "flaky" } },
  ];
  test("keeps writers and drops outsiders silently", async () => {
    const { stub } = client({ writer: true, outsider: false });
    const kept = await keepAuthorizedComments(stub, PR, comments.slice(0, 2));
    expect(kept.map((c) => c.id)).toEqual([1]);
  });
  test("a failed lookup throws a retryable error instead of dropping comments", async () => {
    const { stub } = client({ writer: true, outsider: false, flaky: new Error("boom (404)") });
    const error = await keepAuthorizedComments(stub, PR, comments).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthorLookupError);
    expect(classifyWebhookError(error)).toBe("transient");
  });
  describe("bot authors", () => {
    const bots = [
      { id: 10, user: { login: "devintern[bot]" } },
      { id: 11, user: { login: "other-app[bot]" } },
      { id: 12, user: { login: "allowed-app[bot]" } },
    ];
    afterEach(() => {
      delete process.env.GITHUB_TRUSTED_BOTS;
    });
    test("own bot kept, other bot denied", async () => {
      const { stub } = client({});
      const kept = await keepAuthorizedComments(stub, PR, bots, ["devintern[bot]"]);
      expect(kept.map((c) => c.id)).toEqual([10]);
    });
    test("allowlisted bot kept", async () => {
      process.env.GITHUB_TRUSTED_BOTS = "allowed-app[bot], x[bot]";
      const { stub } = client({});
      const kept = await keepAuthorizedComments(stub, PR, bots, ["devintern[bot]"]);
      expect(kept.map((c) => c.id)).toEqual([10, 12]);
    });
  });
  test("an outsider-only set yields nothing", async () => {
    const { stub } = client({});
    expect(await keepAuthorizedComments(stub, PR, [comments[1]])).toEqual([]);
  });
});

describe("noteAuthorMayTrigger (GitLab)", () => {
  const target = {
    instanceUrl: "https://gitlab.com",
    projectPath: "acme/widgets",
    projectId: 42,
    changeNumber: 3,
  } as unknown as AgentPr;
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  let status = 200;
  let level = 30;
  beforeEach(() => {
    process.env.DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true";
    process.env.GITLAB_CODE_HOST_TOKEN = "t";
    delete process.env.GITLAB_CODE_HOST_URL;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ access_level: level }), { status })) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env = { ...saved };
  });

  test("the worker's own note starts nothing, whichever account posted it", async () => {
    const payload = {
      user: { id: 1, username: "d" },
      object_attributes: { note: `No change made. Yes.\n\n${FEEDBACK_REPLY_MARKER}` },
    };
    expect(await noteAuthorMayTrigger(payload, target)).toBe(false);
  });

  test("a payload without an author id is ignored", async () => {
    expect(await noteAuthorMayTrigger({ user: {} }, target)).toBe(false);
  });
  test("Developer may trigger; Guest may not; non-member (404) may not", async () => {
    level = 30;
    status = 200;
    expect(await noteAuthorMayTrigger({ user: { id: 1, username: "d" } }, target)).toBe(true);
    level = 10;
    expect(await noteAuthorMayTrigger({ user: { id: 1, username: "g" } }, target)).toBe(false);
    status = 404;
    expect(await noteAuthorMayTrigger({ user: { id: 1, username: "n" } }, target)).toBe(false);
  });
  test("a lookup failure throws so the delivery is retried", async () => {
    status = 401;
    await expect(
      noteAuthorMayTrigger({ user: { id: 1, username: "x" } }, target),
    ).rejects.toThrow();
  });
});
