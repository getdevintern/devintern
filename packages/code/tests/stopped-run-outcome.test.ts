/** Bounds of the code-host lookup behind a stop answer, and its GitLab reads. */

import { afterEach, describe, expect, test } from "bun:test";

import { openBranchReader } from "../src/lib/code-host/branch-reader";
import { stoppedRunMessage } from "../src/lib/relay/stopped-run-outcome";
import type { RunRecord } from "../src/lib/state/run-recorder";

const branch = "feature/eng-1";
const sha = "a".repeat(40);
const run = (confirmed: boolean): RunRecord => ({
  id: 1,
  origin: "task",
  status: "abandoned",
  startedAt: 2_000,
  push: { branch, sha, ...(confirmed ? { confirmed } : {}) },
});

describe("stoppedRunMessage", () => {
  test.each([
    [
      true,
      "Stopped. The branch feature/eng-1 was already pushed. DevIntern could not check whether a pull request was opened.",
    ],
    [
      false,
      "Stopped. DevIntern could not check whether the branch feature/eng-1 was pushed or a pull request was opened.",
    ],
  ])("a lookup that times out still answers (push confirmed: %p)", async (confirmed, message) => {
    const openReader = () => new Promise<never>(() => {});
    expect(await stoppedRunMessage([run(confirmed)], 1_000, { openReader, timeoutMs: 20 })).toBe(
      message,
    );
  });

  test("a credential that cannot be resolved still answers", async () => {
    const openReader = () => Promise.reject(new Error("reauthorize"));
    expect(await stoppedRunMessage([run(true)], 1_000, { openReader })).toContain(
      "could not check whether a pull request was opened",
    );
  });

  test("a failure to record the found pull request still links it", async () => {
    const webUrl = "https://github.com/acme/api/pull/9";
    const message = await stoppedRunMessage([run(true)], 1_000, {
      openReader: async () => ({
        branchHead: async () => sha,
        openChangeRequest: async () => ({
          change: {
            provider: "github",
            instanceUrl: "https://github.com",
            projectPath: "acme/api",
            number: 9,
            webUrl,
          },
          createdAt: 3_000,
        }),
      }),
      recordFound: () => {
        throw new Error("database is locked");
      },
    });
    expect(message).toBe(`Stopped. The pull request was left as is: ${webUrl}`);
  });
});

describe("openBranchReader on GitLab", () => {
  const originalFetch = globalThis.fetch;
  const env = {
    DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
    GITLAB_CODE_HOST_TOKEN: "test-token",
  };
  const remote = "git@gitlab.com:acme/api.git";

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function gitlab(branchResponse: () => Response, mergeRequests: unknown[]) {
    globalThis.fetch = (async (input: unknown) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith("/merge_requests")) return Response.json(mergeRequests);
      if (pathname.includes("/repository/branches/")) return branchResponse();
      return Response.json({ id: 7, path_with_namespace: "acme/api", default_branch: "main" });
    }) as typeof fetch;
  }

  test("reads the branch head and the open merge request", async () => {
    const webUrl = "https://gitlab.com/acme/api/-/merge_requests/3";
    gitlab(
      () => Response.json({ commit: { id: sha } }),
      [
        {
          iid: 3,
          web_url: webUrl,
          source_branch: branch,
          source_project_id: 7,
          created_at: "2026-12-17T07:21:40.691+07:00",
        },
      ],
    );
    const reader = (await openBranchReader(remote, env))!;
    expect(await reader.branchHead(branch)).toBe(sha);
    expect(await reader.openChangeRequest(branch)).toEqual({
      change: {
        provider: "gitlab",
        instanceUrl: "https://gitlab.com",
        projectId: "7",
        projectPath: "acme/api",
        number: 3,
        webUrl,
      },
      createdAt: Date.parse("2026-12-17T00:21:40.691Z"),
    });
  });

  test("a missing branch and no merge request are confirmed answers", async () => {
    gitlab(() => new Response("{}", { status: 404 }), []);
    const reader = (await openBranchReader(remote, env))!;
    expect(await reader.branchHead(branch)).toBeNull();
    expect(await reader.openChangeRequest(branch)).toBeNull();
  });

  test("a failed read throws instead of reading as absent", async () => {
    globalThis.fetch = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const reader = (await openBranchReader(remote, env))!;
    expect(reader.branchHead(branch)).rejects.toThrow();
    expect(reader.openChangeRequest(branch)).rejects.toThrow();
  });

  test("no reader without credentials", async () => {
    expect(await openBranchReader(remote, {})).toBeNull();
  });
});
