/**
 * Agent and test processes inherit the worker's environment, state database
 * path included. Only DevIntern entry points may write to it; a script that
 * imports the review pipeline must leave the live run history unchanged.
 *
 * Every subprocess gets a temp `HOME` standing in for the live one.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-store";
import { OWNED_STATE_DBS_ENV } from "../src/lib/state/state-write-guard";

const SRC = join(import.meta.dir, "..", "src");

/** Drive the webhook review path with a mocked GitHub client, then begin a run. */
const SCRATCH_SCRIPT = `
import { GitHubReviewsClient } from "${SRC}/lib/code-host/github/reviews";
import { beginRun, endRun } from "${SRC}/lib/state/run-recorder";
import { processIssueCommentAsync } from "${SRC}/lib/webhook/review-pipeline";
import { DEFAULT_CONFIG } from "${SRC}/lib/webhook/runtime";

Object.assign(GitHubReviewsClient.prototype, {
  getPullRequest: async () => ({
    number: 7, title: "t", body: null, state: "open", html_url: "u",
    head: { ref: "main", sha: "a" }, base: { ref: "main", sha: "b" },
  }),
  getPullRequestReviewComments: async () => [],
  getBotUsername: async () => "devintern",
  userHasPushAccessOrThrow: async () => true,
});
const user = { login: "x", id: 1, type: "User" };
await processIssueCommentAsync({
  action: "created",
  issue: { number: 7, user, pull_request: {} },
  comment: { id: 1, body: "@devintern fix", user },
  repository: { full_name: "acme/widgets" },
  sender: user,
} as never, DEFAULT_CONFIG).catch((error) => console.log(error.message));
beginRun({ origin: "pr_mention", repo: "acme/widgets", prNumber: 7 });
endRun("failed", "scratch");
process.exit(0);
`;

describe("state write guard", () => {
  let dir: string;
  let liveDb: string;
  let script: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "state-write-guard-")));
    liveDb = join(dir, ".devintern", "state", "queue.db");
    mkdirSync(join(dir, ".devintern", "state"), { recursive: true });
    script = join(dir, "scratch.ts");
    writeFileSync(script, SCRATCH_SCRIPT);
    const store = new RunStore(liveDb);
    store.createRun({ origin: "task", taskKey: "REAL-1" });
    store.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Run a Bun subprocess the way a worker's harness child would see the world. */
  function runChild(args: string[], env: Record<string, string> = {}) {
    const result = Bun.spawnSync([process.execPath, ...args], {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        TMPDIR: dir,
        GIT_CEILING_DIRECTORIES: dir,
        SENTRY_DISABLED: "1",
        DEVINTERN_SKIP_LICENSE_CHECK: "1",
        DEVINTERN_WORKER_SUBPROCESS: "1",
        ...env,
      },
    });
    return { code: result.exitCode, output: `${result.stdout}${result.stderr}` };
  }

  function taskKeys(dbPath: string): (string | null | undefined)[] {
    const store = new RunStore(dbPath, { readonly: true });
    try {
      return store.listRuns().map((run) => run.taskKey ?? run.repo);
    } finally {
      store.close();
    }
  }

  test("a scratch script cannot write to the default live database", () => {
    const { output } = runChild([script]);
    expect(output).toContain("Refusing to write to the live DevIntern state database");
    expect(output).toContain("Run recording (begin) failed");
    expect(taskKeys(liveDb)).toEqual(["REAL-1"]);
  });

  test("nor to a database an ancestor devintern process owns", () => {
    const ownedDb = join(dir, "workspace", "state", "queue.db");
    mkdirSync(join(dir, "workspace", "state"), { recursive: true });
    new RunStore(ownedDb).close();

    const { output } = runChild([script], {
      WEBHOOK_QUEUE_DB: ownedDb,
      [OWNED_STATE_DBS_ENV]: ownedDb,
    });
    expect(output).toContain("Run recording (begin) failed");
    expect(taskKeys(ownedDb)).toEqual([]);
  });

  test("a script keeps writing to its own temporary database", () => {
    const scratchDb = join(dir, "scratch.db");
    runChild([script], { WEBHOOK_QUEUE_DB: scratchDb, [OWNED_STATE_DBS_ENV]: liveDb });
    expect(taskKeys(scratchDb)).toContain("acme/widgets");
    expect(taskKeys(liveDb)).toEqual(["REAL-1"]);
  });

  test("a devintern command run by an agent still writes to the live database", () => {
    writeFileSync(
      join(dir, ".devintern", "workspace.toml"),
      `[defaults]\ntracker = "markdown"\n[[repos]]\nname = "web"\nremote = "git@github.com:acme/web.git"\n`,
    );

    const { code, output } = runChild(
      [join(SRC, "index.ts"), "worker", "add", "--repo", "web", "--title", "delegated"],
      { WEBHOOK_QUEUE_DB: liveDb, [OWNED_STATE_DBS_ENV]: liveDb },
    );

    expect(output).not.toContain("Refusing to write");
    expect(code).toBe(0);
    const tasks = new InjectedTaskStore(liveDb, { readonly: true });
    try {
      expect(tasks.list().map((task) => task.title)).toEqual(["delegated"]);
    } finally {
      tasks.close();
    }
  });
});
