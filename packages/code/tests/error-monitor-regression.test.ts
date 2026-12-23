import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { ErrorMonitorAcquirer } from "../src/lib/acquirers/error-monitor";
import type { TaskExecutionResult } from "../src/lib/acquirers/task-polling";
import { SentryClient } from "../src/lib/observability/sentry-client";
import type { SentryIssue } from "../src/lib/observability/sentry-client";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";
import { sanitizeMarkdownTaskKey } from "@devintern/task-trackers";
import type { WorkspaceConfig } from "../src/lib/workspace/config";
import {
  createOpenFixPrLookup,
  errorMonitorTaskFileStem,
} from "../src/lib/workspace/error-monitor-fix-pr";

const HOUR = 3_600_000;

function issue(overrides: Partial<SentryIssue> = {}): SentryIssue {
  return {
    externalId: "issue:1001",
    displayId: "APP-1",
    occurrenceCount: 12,
    id: "1001",
    shortId: "APP-1",
    title: "TypeError: boom",
    culprit: "src/app.ts in handler",
    level: "error",
    status: "unresolved",
    substatus: "ongoing",
    count: "12",
    firstSeen: "2026-08-20T10:00:00Z",
    lastSeen: "2026-08-21T09:00:00Z",
    permalink: "https://sentry.io/organizations/acme/issues/1001/",
    ...overrides,
  };
}

let dir: string;
let queue: WebhookQueue;
let spies: { mockRestore(): void }[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "error-monitor-regression-"));
  queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
  spies = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  queue.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a held source does not read the provider until it is released", async () => {
  let held = true;
  let reads = 0;
  const runs: string[] = [];
  const acquirer = new ErrorMonitorAcquirer<SentryIssue>({
    sourceId: "held",
    intervalSeconds: 60,
    queue,
    isHeld: () => held,
    provider: {
      providerName: "sentry",
      fetchIssues: async () => {
        reads++;
        return [issue()];
      },
      validateIssue: () => ({ valid: true }),
      buildTaskMarkdown: () => "task",
    },
    executeTask: async (handled) => {
      runs.push(handled.displayId);
      return true;
    },
  });

  await acquirer.tick();
  expect(reads).toBe(0);
  expect(runs).toEqual([]);

  held = false;
  await acquirer.tick();
  expect(reads).toBe(1);
  expect(runs).toEqual(["APP-1"]);
});

describe("regressed issues", () => {
  function setup() {
    const state = {
      current: issue(),
      regressedAt: null as number | null,
      openPr: null as string | null,
      lookupError: null as Error | null,
      result: true as TaskExecutionResult,
    };
    const runs: (number | undefined)[] = [];
    const acquirer = new ErrorMonitorAcquirer<SentryIssue>({
      sourceId: "test",
      intervalSeconds: 60,
      queue,
      provider: {
        providerName: "sentry",
        fetchIssues: async () => [state.current],
        validateIssue: () => ({ valid: true }),
        buildTaskMarkdown: () => "task",
        regressedAt: async () => state.regressedAt,
      },
      findOpenFixPr: async () => {
        if (state.lookupError) throw state.lookupError;
        return state.openPr;
      },
      executeTask: async (_issue, _markdown, _onOutcome, regressedAt) => {
        runs.push(regressedAt);
        return state.result;
      },
    });
    return { state, runs, acquirer };
  }

  test("runs an issue seen for the first time", async () => {
    const { runs, acquirer } = setup();
    await acquirer.tick();
    expect(runs).toEqual([undefined]);
  });

  test("does not re-run a still-open issue", async () => {
    const { runs, acquirer } = setup();
    await acquirer.tick();
    await acquirer.tick();
    await acquirer.tick();
    expect(runs).toEqual([undefined]);
  });

  test("does not re-run for a regression older than the first run", async () => {
    const { state, runs, acquirer } = setup();
    state.regressedAt = Date.now() - HOUR;
    await acquirer.tick();
    await acquirer.tick();
    expect(runs).toEqual([undefined]);
  });

  test("re-runs a regressed issue once per regression", async () => {
    const { state, runs, acquirer } = setup();
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    spies.push(clock);
    await acquirer.tick();

    state.regressedAt = start + HOUR;
    clock.mockReturnValue(start + 2 * HOUR);
    await acquirer.tick();
    await acquirer.tick();
    expect(runs).toEqual([undefined, start + HOUR]);

    state.regressedAt = start + 3 * HOUR;
    clock.mockReturnValue(start + 4 * HOUR);
    await acquirer.tick();
    await acquirer.tick();
    expect(runs).toEqual([undefined, start + HOUR, start + 3 * HOUR]);
  });

  test("respects min_occurrences for a regression", async () => {
    const { state, runs, acquirer } = setup();
    await acquirer.tick();
    state.current = issue({ occurrenceCount: 1 });
    state.regressedAt = Date.now() + HOUR;
    await acquirer.tick();
    expect(runs).toEqual([undefined]);
  });

  test("does not re-run while the previous fix PR is open, nor after it merges", async () => {
    const { state, runs, acquirer } = setup();
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    spies.push(clock);
    await acquirer.tick();

    state.regressedAt = start + HOUR;
    state.openPr = "https://github.com/acme/app/pull/7";
    clock.mockReturnValue(start + 2 * HOUR);
    await acquirer.tick();
    expect(runs).toEqual([undefined]);

    state.openPr = null;
    await acquirer.tick();
    expect(runs).toEqual([undefined]);
  });

  test("leaves the regression unclaimed when the PR lookup fails", async () => {
    const { state, runs, acquirer } = setup();
    await acquirer.tick();
    state.regressedAt = Date.now() + HOUR;
    state.lookupError = new Error("github unavailable");
    await acquirer.tick();
    expect(runs).toEqual([undefined]);

    state.lookupError = null;
    await acquirer.tick();
    expect(runs).toEqual([undefined, state.regressedAt]);
  });

  test("a deferred regression run is retried", async () => {
    const { state, runs, acquirer } = setup();
    await acquirer.tick();
    state.regressedAt = Date.now() + HOUR;
    state.result = "deferred";
    await acquirer.tick();
    state.result = true;
    await acquirer.tick();
    expect(runs).toEqual([undefined, state.regressedAt, state.regressedAt]);
  });

  test("a retry-gate skip keeps the regression claimed", async () => {
    const { state, runs, acquirer } = setup();
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    spies.push(clock);
    await acquirer.tick();
    state.regressedAt = start + HOUR;
    state.result = "skipped";
    clock.mockReturnValue(start + 2 * HOUR);
    await acquirer.tick();
    await acquirer.tick();
    expect(runs).toEqual([undefined, start + HOUR]);
  });
});

describe("regression read failures", () => {
  function setup(respond: () => Response) {
    let now = Date.now();
    let issues = Array.from({ length: 8 }, (_, i) =>
      issue({ id: String(i), externalId: `issue:${i}`, substatus: "regressed" }),
    );
    for (const handled of issues) queue.tryMarkProcessed("errors:sentry:test", handled.externalId);
    const requests = { list: 0, details: 0 };
    const client = new SentryClient({
      authToken: "t",
      organization: "acme",
      fetchImpl: (async () => {
        requests.details++;
        return respond();
      }) as unknown as typeof fetch,
    });
    const runs: string[] = [];
    const acquirer = new ErrorMonitorAcquirer<SentryIssue>({
      sourceId: "test",
      intervalSeconds: 60,
      queue,
      now: () => now,
      provider: {
        providerName: "sentry",
        fetchIssues: async () => {
          requests.list++;
          return issues;
        },
        validateIssue: () => ({ valid: true }),
        buildTaskMarkdown: () => "task",
        regressedAt: (candidate) => client.regressedAt(candidate),
      },
      executeTask: async (candidate) => {
        runs.push(candidate.externalId);
        return true;
      },
    });
    return {
      acquirer,
      requests,
      runs,
      advance: (ms: number) => (now += ms),
      add: (next: SentryIssue) => (issues = [...issues, next]),
    };
  }

  test("a 429 stops the tick and pauses polling until Retry-After passes", async () => {
    const { acquirer, requests, advance } = setup(
      () => new Response(null, { status: 429, headers: { "Retry-After": "600" } }),
    );
    expect((await acquirer.tick()).status).toBe("rate-limited");
    expect(requests).toEqual({ list: 1, details: 1 });

    advance(599_000);
    expect((await acquirer.tick()).skipped).toBe(true);
    expect(requests).toEqual({ list: 1, details: 1 });

    advance(2_000);
    await acquirer.tick();
    expect(requests).toEqual({ list: 2, details: 2 });
  });

  test("a 403 stops regression reads for the tick but not new issues", async () => {
    spies.push(spyOn(console, "error").mockImplementation(() => {}));
    const { acquirer, requests, runs, add } = setup(() => new Response(null, { status: 403 }));
    add(issue({ id: "new", externalId: "issue:new" }));
    await acquirer.tick();
    expect(requests.details).toBe(1);
    expect(runs).toEqual(["issue:new"]);

    await acquirer.tick();
    expect(requests.details).toBe(2);
  });
});

describe("SentryClient.regressedAt", () => {
  function client(requests: string[], activity: unknown[]) {
    return new SentryClient({
      authToken: "t",
      organization: "acme",
      fetchImpl: (async (input: string | URL | Request) => {
        requests.push(String(input));
        return Response.json({ id: "1001", activity });
      }) as typeof fetch,
    });
  }

  test("makes no request for an issue that is not regressed", async () => {
    const requests: string[] = [];
    expect(await client(requests, []).regressedAt(issue())).toBeNull();
    expect(requests).toEqual([]);
  });

  test("returns the newest set_regression time, cached until lastSeen changes", async () => {
    const requests: string[] = [];
    const sentry = client(requests, [
      { type: "note", dateCreated: "2026-12-17T00:00:00Z" },
      { type: "set_regression", dateCreated: "2026-12-16T03:00:00Z" },
      { type: "set_resolved", dateCreated: "2026-12-15T12:00:00Z" },
      { type: "set_regression", dateCreated: "2026-12-10T03:00:00Z" },
    ]);
    const regressed = issue({ substatus: "regressed" });
    expect(await sentry.regressedAt(regressed)).toBe(Date.parse("2026-12-16T03:00:00Z"));
    await sentry.regressedAt(regressed);
    expect(requests).toEqual(["https://sentry.io/api/0/organizations/acme/issues/1001/"]);
    await sentry.regressedAt({ ...regressed, lastSeen: "2026-12-16T05:00:00Z" });
    expect(requests).toHaveLength(2);
  });

  test("returns null when the activity has no regression entry", async () => {
    expect(await client([], []).regressedAt(issue({ substatus: "regressed" }))).toBeNull();
  });
});

describe("createOpenFixPrLookup", () => {
  function lookup(taskKey: string, closedOnHost: boolean) {
    const workerState = new WorkerState(join(dir, "queue.db"));
    workerState.recordAgentPr({ repo: "acme/app", prNumber: 7, taskKey });
    const find = createOpenFixPrLookup({
      config: {} as WorkspaceConfig,
      workspaceDir: dir,
      workerState,
      sourceId: "sentry-app",
      repo: "app",
      isClosedOnHost: async () => closedOnHost,
    });
    return find(issue()).finally(() => workerState.close());
  }

  test.each([
    ["sentry-app-app-1", false, "https://github.com/acme/app/pull/7"],
    ["sentry-app-app-1-regression-1797000000", false, "https://github.com/acme/app/pull/7"],
    ["sentry-app-app-1", true, null],
    ["sentry-app-app-12", false, null],
    ["sentry-app-app-12-regression-1797000000", false, null],
  ])("%s (closed on host: %p) -> %p", async (taskKey, closed, expected) => {
    expect(await lookup(taskKey, closed)).toBe(expected);
  });

  describe.each([
    {
      host: "Bitbucket",
      provider: "bitbucket" as const,
      instanceUrl: "https://bitbucket.org",
      webUrl: "https://bitbucket.org/acme/app/pull-requests/7",
      remote: "git@bitbucket.org:acme/app.git",
      env: { BITBUCKET_TOKEN: "t" },
      apiUrl: "https://api.bitbucket.org/2.0/repositories/acme/app/pullrequests/7",
      open: { state: "OPEN" },
      merged: { state: "MERGED", destination: { branch: { name: "main" } } },
    },
    {
      host: "GitLab",
      provider: "gitlab" as const,
      instanceUrl: "https://gitlab.com",
      webUrl: "https://gitlab.com/acme/app/-/merge_requests/7",
      remote: "git@gitlab.com:acme/app.git",
      env: { DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true", GITLAB_CODE_HOST_TOKEN: "t" },
      apiUrl: "https://gitlab.com/api/v4/projects/acme%2Fapp/merge_requests/7",
      open: { state: "opened" },
      merged: { state: "merged", merged_at: "2026-12-15T12:00:00Z", target_branch: "main" },
    },
  ])("$host fix PR recorded as open", (host) => {
    async function regress(respond: () => Response | Promise<Response>, timeoutMs?: number) {
      const workerState = new WorkerState(join(dir, "queue.db"));
      workerState.recordAgentChangeRequest(
        {
          provider: host.provider,
          instanceUrl: host.instanceUrl,
          projectPath: "acme/app",
          number: 7,
          webUrl: host.webUrl,
        },
        { taskKey: "sentry-app-app-1" },
      );
      const requests: string[] = [];
      const signals: (AbortSignal | null | undefined)[] = [];
      spies.push(
        spyOn(globalThis, "fetch").mockImplementation((async (
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          requests.push(String(input));
          signals.push(init?.signal);
          return respond();
        }) as typeof fetch),
      );
      const runs: (number | undefined)[] = [];
      let regressedAt: number | null = null;
      const config = {
        repos: [{ name: "app", remote: host.remote, env: host.env }],
        teams: [],
        defaults: {},
      } as unknown as WorkspaceConfig;
      const acquirer = new ErrorMonitorAcquirer<SentryIssue>({
        sourceId: "sentry-app",
        intervalSeconds: 60,
        queue,
        provider: {
          providerName: "sentry",
          fetchIssues: async () => [issue()],
          validateIssue: () => ({ valid: true }),
          buildTaskMarkdown: () => "task",
          regressedAt: async () => regressedAt,
        },
        findOpenFixPr: createOpenFixPrLookup({
          config,
          workspaceDir: dir,
          workerState,
          sourceId: "sentry-app",
          repo: "app",
          timeoutMs,
        }),
        executeTask: async (_issue, _markdown, _onOutcome, at) => {
          runs.push(at);
          return true;
        },
      });
      await acquirer.tick();
      regressedAt = Date.now() + HOUR;
      await acquirer.tick();
      const open = workerState.listOpenAgentChangeRequests().length;
      workerState.close();
      return { runs, requests, signals, open, regressedAt };
    }

    test("re-runs after a merge nobody recorded, and records the merge", async () => {
      const result = await regress(() => Response.json(host.merged));
      expect(result.requests).toEqual([host.apiUrl]);
      expect(result.runs).toEqual([undefined, result.regressedAt]);
      expect(result.open).toBe(0);
    });

    test("does not re-run while the host reports it open", async () => {
      const result = await regress(() => Response.json(host.open));
      expect(result.requests).toEqual([host.apiUrl]);
      expect(result.runs).toEqual([undefined]);
      expect(
        queue.latestProcessedAt("errors:sentry:sentry-app", "issue:1001", "@regressed:"),
      ).not.toBeNull();
    });

    test("leaves the regression unclaimed when the host cannot answer", async () => {
      const result = await regress(() => Response.json({}, { status: 403 }));
      expect(result.runs).toEqual([undefined]);
      expect(result.open).toBe(1);
      expect(
        queue.tryMarkProcessed(
          "errors:sentry:sentry-app",
          `issue:1001@regressed:${result.regressedAt}`,
        ),
      ).toBe(true);
    });

    test("gives up on a host that never responds, leaving the regression unclaimed", async () => {
      // Ignores the signal too, so the deadline itself has to end the tick.
      const result = await regress(() => new Promise<Response>(() => {}), 50);
      expect(result.requests).toEqual([host.apiUrl]);
      expect(result.signals[0]?.aborted).toBe(true);
      expect(result.runs).toEqual([undefined]);
      expect(result.open).toBe(1);
      expect(
        queue.tryMarkProcessed(
          "errors:sentry:sentry-app",
          `issue:1001@regressed:${result.regressedAt}`,
        ),
      ).toBe(true);
    });
  });

  test("long ids sharing a prefix keep separate regression keys and open PRs", async () => {
    const sourceId = "sentry-production-payments-backend-service";
    const ids = ["PAYMENTS-BACKEND-API-1A2", "PAYMENTS-BACKEND-API-3B4"] as const;
    const keys = ids.map((id) =>
      sanitizeMarkdownTaskKey(errorMonitorTaskFileStem(sourceId, id, 1_797_000_000_123)),
    );
    expect(keys[0]).not.toBe(keys[1]);

    const workerState = new WorkerState(join(dir, "queue.db"));
    try {
      const find = createOpenFixPrLookup({
        config: {} as WorkspaceConfig,
        workspaceDir: dir,
        workerState,
        sourceId,
        repo: "app",
        isClosedOnHost: async () => false,
      });
      workerState.recordAgentPr({ repo: "acme/app", prNumber: 7, taskKey: keys[0] });
      expect(await find(issue({ displayId: ids[0] }))).toBe("https://github.com/acme/app/pull/7");
      expect(await find(issue({ displayId: ids[1] }))).toBeNull();
      workerState.markAgentPrClosed("acme/app", 7);
      workerState.recordAgentPr({ repo: "acme/app", prNumber: 8, taskKey: keys[1] });
      expect(await find(issue({ displayId: ids[0] }))).toBeNull();
      expect(await find(issue({ displayId: ids[1] }))).toBe("https://github.com/acme/app/pull/8");
    } finally {
      workerState.close();
    }
  });

  test("the regression suffix survives a long source id", () => {
    const stem = errorMonitorTaskFileStem("x".repeat(120), "APP-1", 1_797_000_000_123);
    expect(stem).toHaveLength(80);
    expect(stem).toEndWith("-regression-1797000000");
  });
});
