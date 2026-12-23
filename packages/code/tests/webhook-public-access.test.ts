import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { LicenseCheckResult } from "@devintern/license-check";
import type { RepositoryVisibility } from "../src/lib/code-host/shared";
import {
  LICENSE_SCOPE_ENV,
  resetLicenseScopeForTests,
  resolvePrAttribution,
} from "../src/lib/config/license-scope";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import type { AgentPr } from "../src/lib/state/worker-state";
import { processGitLabWithPersistence } from "../src/lib/webhook/gitlab-webhook";
import {
  applyListenerLicense,
  listenerMayAct,
  resetListenerGateForTests,
} from "../src/lib/webhook/public-access";
import type { ListenerProbes } from "../src/lib/webhook/public-access";
import { mentionedByWriter } from "../src/lib/webhook/review-guards";
import {
  processIssueCommentWithPersistence,
  processReviewWithPersistence,
} from "../src/lib/webhook/review-pipeline";
import { VISIBILITY_TTL_MS } from "../src/lib/worker/repo-access";
import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import type { PullRequestInfo } from "../src/lib/code-host/github/reviews-types";
import { Utils } from "../src/lib/utils";
import { DEFAULT_CONFIG, runtime } from "../src/lib/webhook/runtime";
import type { IssueCommentEvent, PullRequestReviewEvent } from "../src/types/github-webhooks";

const originalFetch = globalThis.fetch;
const originalEntrypoint = process.argv[1]!;
const ENV_KEYS = [
  "PR_ATTRIBUTION",
  "GITLAB_CODE_HOST_TOKEN",
  "GITLAB_CODE_HOST_URL",
  "DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST",
  "E2E_CHILD_ENV_FILE",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

let logs: string[] = [];
let spies: Array<{ mockRestore: () => void }> = [];

beforeEach(() => {
  resetLicenseScopeForTests();
  resetListenerGateForTests();
  logs = [];
  spies = (["log", "warn"] as const).map((method) =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    }),
  );
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  resetLicenseScopeForTests();
  resetListenerGateForTests();
  globalThis.fetch = originalFetch;
  process.argv[1] = originalEntrypoint;
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const freeTier = (): LicenseCheckResult => ({
  valid: true,
  source: "entitlement",
  scope: "public-repos",
  message: "Free for public repositories",
});

/** A served checkout whose visibility and clock the test controls. */
function served(remote = "https://github.com/acme/widgets.git") {
  const state = {
    visibility: "public" as RepositoryVisibility | undefined,
    internal: false,
    now: 0,
    lookups: 0,
  };
  const probes: ListenerProbes = {
    remoteUrl: async () => remote,
    visibility: async () => {
      state.lookups += 1;
      return state.visibility;
    },
    isInternal: async () => state.internal,
    now: () => state.now,
  };
  return { state, probes };
}

const widgets = { provider: "github" as const, projectPath: "Acme/Widgets" };
const held = () => logs.filter((line) => line.includes("Holding"));

describe("listener startup", () => {
  test("a public repository starts and forces the footer on", async () => {
    process.env.PR_ATTRIBUTION = "0";
    const result = freeTier();
    await applyListenerLicense(result, served().probes);
    expect(result.valid).toBe(true);
    expect(process.env[LICENSE_SCOPE_ENV]).toBe("public-repos");
    expect(resolvePrAttribution()).toBe(true);
    expect(await listenerMayAct(widgets)).toBe(true);
  });

  test.each([
    ["private", false, "private repository"],
    ["private", true, "GitLab internal project"],
    [undefined, false, "visibility unknown"],
  ] as const)("visibility %p (internal: %p) is denied", async (visibility, internal, reason) => {
    const { state, probes } = served();
    state.visibility = visibility;
    state.internal = internal;
    const result = freeTier();
    await applyListenerLicense(result, probes);
    expect(result).toMatchObject({ valid: false, source: "none" });
    expect(result.message).toContain('"acme/widgets" needs a Solo or Team license');
    expect(result.message).toContain(reason);
    expect(result.message).toContain("https://devintern.com/pricing");
  });

  test.each([undefined, "/srv/git/widgets.git"])(
    "a checkout whose origin is %p is denied as unknown",
    async (remote) => {
      const result = freeTier();
      await applyListenerLicense(result, { remoteUrl: async () => remote });
      expect(result.valid).toBe(false);
      expect(result.message).toContain("visibility unknown");
    },
  );

  test("a paid license starts on a private repository without any lookup", async () => {
    process.env.PR_ATTRIBUTION = "0";
    const { state, probes } = served();
    state.visibility = "private";
    const result: LicenseCheckResult = {
      valid: true,
      source: "license-key",
      scope: "all",
      message: "License key is valid.",
    };
    await applyListenerLicense(result, probes);
    expect(result.valid).toBe(true);
    expect(state.lookups).toBe(0);
    expect(resolvePrAttribution()).toBe(false);
    expect(await listenerMayAct(widgets)).toBe(true);
    expect(await listenerMayAct({ provider: "github", projectPath: "other/repo" })).toBe(true);
  });

  test("a denied check (not signed in) is left as it is", async () => {
    const result: LicenseCheckResult = { valid: false, source: "none", message: "Not signed in." };
    await applyListenerLicense(result, served().probes);
    expect(result).toEqual({ valid: false, source: "none", message: "Not signed in." });
    expect(process.env[LICENSE_SCOPE_ENV]).toBeUndefined();
  });
});

describe("while running", () => {
  test("a flip to private stops work after the cache lifetime and logs once", async () => {
    const { state, probes } = served();
    await applyListenerLicense(freeTier(), probes);
    expect(await listenerMayAct(widgets)).toBe(true);

    state.visibility = "private";
    expect(await listenerMayAct(widgets)).toBe(true);
    state.now = VISIBILITY_TTL_MS;
    expect(await listenerMayAct(widgets)).toBe(false);
    state.now = 2 * VISIBILITY_TTL_MS;
    expect(await listenerMayAct(widgets)).toBe(false);
    expect(held()).toHaveLength(1);
    expect(held()[0]).toContain("private repository");

    state.visibility = "public";
    state.now = 3 * VISIBILITY_TTL_MS;
    expect(await listenerMayAct(widgets)).toBe(true);
  });

  test("a failed lookup keeps the event retryable and is not cached", async () => {
    const dir = mkdtempSync(join(tmpdir(), "devintern-listener-queue-"));
    const queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
    const previousQueue = runtime.queue;
    runtime.queue = queue;
    spies.push(spyOn(console, "error").mockImplementation(() => {}));
    try {
      const { state, probes } = served();
      await applyListenerLicense(freeTier(), probes);
      state.visibility = undefined;
      state.now = VISIBILITY_TTL_MS;
      const event = {
        repository: { full_name: "acme/widgets" },
        pull_request: { number: 1 },
      } as unknown as PullRequestReviewEvent;
      const delivery = { source: "github", externalId: "d1" };
      expect(queue.beginDelivery(delivery.source, delivery.externalId)).toBe("started");
      const [eventId] = queue.enqueueDelivery(delivery, [
        { eventType: "pull_request_review", payload: event },
      ]);

      await expect(
        processReviewWithPersistence(eventId, event, DEFAULT_CONFIG, delivery),
      ).rejects.toThrow("visibility unknown");
      expect(queue.getEvent(eventId!)?.status).toBe("pending");
      expect(queue.beginDelivery(delivery.source, delivery.externalId)).toBe("started");

      // Looked up again at once, without waiting out the cache lifetime.
      state.visibility = "public";
      expect(await listenerMayAct(widgets)).toBe(true);
    } finally {
      runtime.queue = previousQueue;
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failed lookup leaves a GitLab event to be retried", async () => {
    const { state, probes } = served("https://gitlab.com/acme/widgets.git");
    await applyListenerLicense(freeTier(), probes);
    state.visibility = undefined;
    state.now = VISIBILITY_TTL_MS;
    spies.push(spyOn(console, "error").mockImplementation(() => {}));
    const settled: string[] = [];
    const queued = {
      target: { provider: "gitlab", projectPath: "acme/widgets" },
    } as unknown as Parameters<typeof processGitLabWithPersistence>[1];

    await expect(
      processGitLabWithPersistence(undefined, queued, (outcome) => settled.push(outcome)),
    ).rejects.toThrow("visibility unknown");
    expect(settled).toEqual(["transient"]);
  });

  test("events of another repository, host, or instance are held and logged once", async () => {
    await applyListenerLicense(freeTier(), served().probes);
    const other = { provider: "github" as const, projectPath: "acme/secret" };
    expect(await listenerMayAct(other)).toBe(false);
    expect(await listenerMayAct(other)).toBe(false);
    expect(held()).toHaveLength(1);
    expect(held()[0]).toContain('serves only "acme/widgets"');
    expect(
      await listenerMayAct({
        provider: "gitlab",
        projectPath: "acme/widgets",
        instanceUrl: "https://gitlab.com",
      }),
    ).toBe(false);
  });

  test("a held GitHub review or comment makes no request and settles", async () => {
    const { state, probes } = served();
    await applyListenerLicense(freeTier(), probes);
    state.visibility = "private";
    state.now = VISIBILITY_TTL_MS;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      throw new Error("no request expected");
    }) as unknown as typeof fetch;
    const repository = { full_name: "acme/widgets" };

    await processReviewWithPersistence(
      undefined,
      { repository, pull_request: { number: 1 } } as unknown as PullRequestReviewEvent,
      DEFAULT_CONFIG,
    );
    await processIssueCommentWithPersistence(
      undefined,
      { repository, issue: { number: 1 } } as unknown as IssueCommentEvent,
      DEFAULT_CONFIG,
    );
    expect(requests).toBe(0);
  });

  test("a GitLab child run carries the scope; a held event starts none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "devintern-listener-child-"));
    try {
      const stub = join(dir, "cli.ts");
      const record = join(dir, "child.json");
      writeFileSync(
        stub,
        `await Bun.write(process.env.E2E_CHILD_ENV_FILE!, JSON.stringify({ scope: process.env.${LICENSE_SCOPE_ENV}, args: process.argv.slice(2) }));\n`,
      );
      process.argv[1] = stub;
      process.env.E2E_CHILD_ENV_FILE = record;
      process.env.GITLAB_CODE_HOST_TOKEN = "test-token";
      process.env.DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true";
      delete process.env.GITLAB_CODE_HOST_URL;
      globalThis.fetch = (async () =>
        Response.json({ access_level: 30 })) as unknown as typeof fetch;
      const { state, probes } = served("https://gitlab.com/acme/widgets.git");
      await applyListenerLicense(freeTier(), probes);
      const queued = {
        event: { kind: "feedback" as const, payload: { user: { id: 5, username: "dev" } } },
        target: {
          provider: "gitlab",
          instanceUrl: "https://gitlab.com",
          projectPath: "acme/widgets",
          changeNumber: 3,
          webUrl: "https://gitlab.com/acme/widgets/-/merge_requests/3",
        } as AgentPr,
      } as unknown as Parameters<typeof processGitLabWithPersistence>[1];

      await processGitLabWithPersistence(undefined, queued);
      const child = JSON.parse(readFileSync(record, "utf8")) as { scope: string; args: string[] };
      expect(child.scope).toBe("public-repos");
      expect(child.args[0]).toBe("address-review");

      rmSync(record);
      state.visibility = "private";
      state.now = VISIBILITY_TTL_MS;
      await processGitLabWithPersistence(undefined, queued);
      expect(existsSync(record)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a writer's top-level comment on a fork PR", () => {
  test.each([
    [{ full_name: "outsider/widgets" }, "outsider/widgets"],
    [null, "an unavailable fork"],
  ])("head %p is refused before any worktree", async (headRepo, where) => {
    await applyListenerLicense(freeTier(), served().probes);
    const client = GitHubReviewsClient.prototype;
    const posted = spyOn(client, "postPullRequestComment").mockResolvedValue(undefined as never);
    const worktree = spyOn(Utils, "prepareReviewWorktree");
    spies.push(
      posted,
      worktree,
      spyOn(client, "getPullRequest").mockResolvedValue({
        number: 7,
        state: "open",
        head: { ref: "main", sha: "abc", repo: headRepo },
        base: { ref: "main", sha: "def" },
      } as PullRequestInfo),
      spyOn(client, "getPullRequestReviewComments").mockResolvedValue([]),
      spyOn(client, "getBotUsername").mockResolvedValue("devintern"),
      spyOn(client, "userHasPushAccessOrThrow").mockResolvedValue(true),
    );

    await processIssueCommentWithPersistence(
      undefined,
      {
        repository: { full_name: "acme/widgets" },
        issue: { number: 7, user: { login: "outsider" } },
        comment: { id: 1, body: "@devintern fix this", user: { login: "writer" } },
      } as unknown as IssueCommentEvent,
      DEFAULT_CONFIG,
    );

    expect(posted).toHaveBeenCalledTimes(1);
    expect(posted.mock.calls[0]?.[3]).toContain(`lives in ${where}`);
    expect(worktree).not.toHaveBeenCalled();
  });
});

describe("mentionedByWriter", () => {
  const client = {
    userHasPushAccessOrThrow: async (_o: string, _r: string, login: string) => login === "writer",
  } as unknown as GitHubReviewsClient;
  const event = {
    repository: { full_name: "acme/widgets" },
    pull_request: { number: 7 },
    review: { body: "a thought" },
  } as unknown as PullRequestReviewEvent;
  const comment = (login: string) =>
    ({ id: 1, body: "@devintern run this", user: { login } }) as never;
  const check = (login: string) =>
    mentionedByWriter(client, event, {
      comments: [comment(login)],
      botName: "devintern",
      botCandidates: ["devintern"],
    });

  test("on the public-repos scope only a writer's mention counts", async () => {
    await applyListenerLicense(freeTier(), served().probes);
    expect(await check("outsider")).toBe(false);
    expect(await check("writer")).toBe(true);
  });

  test("elsewhere the caller's own mention check stands", async () => {
    expect(await check("outsider")).toBe(true);
  });
});
