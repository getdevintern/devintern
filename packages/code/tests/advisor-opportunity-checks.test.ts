import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { setAdvisorStatus } from "../src/lib/advisor/change-status";
import { readAdvisor, storeEvaluation } from "../src/lib/advisor/evaluate";
import type { HostActivity } from "../src/lib/advisor/host-activity";
import { initHostSchema, writeHostActivity } from "../src/lib/advisor/host-store";
import { readOpportunities } from "../src/lib/advisor/opportunities";
import { matchesUnknown, mergeOpportunities } from "../src/lib/advisor/opportunity-state";
import { normalizeTaskTitle } from "../src/lib/advisor/opportunity-checks/repeated-task";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { enqueuePlan } from "../src/lib/plans/enqueue-plan";
import { initPlanSchema, PlanStore } from "../src/lib/state/plans";
import { runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import { enqueueInjectedTask } from "../src/lib/workspace/injected-enqueue";
import { AdvisorFixture, DAY, HOUR, NOW } from "./advisor-fixture";

const toml = (...repos: string[]) =>
  [
    '[defaults]\ntracker = "markdown"\n',
    ...repos.map(
      (repo) => `[[repos]]\nname = "${repo}"\nremote = "https://github.com/acme/${repo}.git"\n`,
    ),
  ].join("\n");

let fixture: AdvisorFixture;
const useWorkspace = (text: string) => {
  fixture?.dispose();
  fixture = new AdvisorFixture(text);
};
beforeEach(() => {
  setSystemTime(new Date(NOW));
  fixture = new AdvisorFixture(toml("web", "api"));
});
afterEach(() => {
  setSystemTime();
  fixture.dispose();
});

function put(path: string, content: string, repo = "web"): void {
  const file = join(fixture.workspaceDir, "worktrees", repo, "base", path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}
const configure = (text: string) =>
  appendFileSync(join(fixture.workspaceDir, "workspace.toml"), `\n${text}\n`);
const read = (all = false, now = NOW) =>
  readAdvisor({ ...fixture.target, now }, { all }).opportunities ?? [];
const keys = (now = NOW) => read(false, now).map(({ key }) => key);

const statusOf = (key: string, now = NOW) =>
  read(true, now).find((opportunity) => opportunity.key === key)?.status;
const checkoutDir = (repo = "web") => join(fixture.workspaceDir, "worktrees", repo, "base");

const RED = "pack:ci-red-fixer:web";
/** What the worker's daily lookup stores; null when the code host could not be read. */
const storeCi = (failedCommits: number | null) => {
  const activity: HostActivity = {
    ci: failedCommits === null ? null : { failedCommits, commits: 12 },
    passedOnRerun: null,
    reviews: null,
    cliReady: null,
  };
  initHostSchema(fixture.db);
  const repo = { name: "web", remote: "https://github.com/acme/web.git" };
  writeHostActivity(fixture.db, repo, NOW, activity);
};

test("a new workspace gets none of them", () => {
  storeEvaluation(fixture.target);
  expect(read(true)).toEqual([]);
});

describe("sentry-unmonitored", () => {
  const KEY = "sentry-unmonitored:web";
  const MONITOR =
    '[[error_monitors]]\nid = "m"\nprovider = "sentry"\nrepo = "web"\norganization = "acme"\nproject = "web"';

  test("an SDK without a monitor yields one opportunity in the contract's shape", () => {
    put("package.json", '{"dependencies": {"@sentry/node": "^9.0.0"}}');
    expect(read()).toEqual([
      {
        key: KEY,
        status: "open",
        repo: "web",
        title: "Turn web's Sentry errors into fixes",
        detail:
          "web lists a Sentry SDK in package.json, and no error monitor covers it. A monitor lets the worker pick up its unresolved errors.",
        action: { kind: "open_docs" },
        requires: ["access to your Sentry organization"],
        docsPath: "/docs/code/sentry-integration",
        firstSeenAt: NOW,
        lastSeenAt: NOW,
      },
    ]);
  });

  test.each([
    ["package.json", '{"devDependencies": {"@sentry/react": "9"}}'],
    ["apps/shop/package.json", '{"dependencies": {"@sentry/nextjs": "9"}}'],
    ["requirements.txt", "django\nsentry-sdk[django]==2.1\n"],
    ["pyproject.toml", '[project]\ndependencies = ["sentry-sdk>=2"]'],
    ["pyproject.toml", '[tool.poetry.dependencies]\nsentry-sdk = "^2"'],
    ["pyproject.toml", '[dependency-groups]\nprod = ["sentry_sdk"]'],
    ["Gemfile", 'gem "sentry-rails"\n'],
    ["go.mod", "require (\n\tgithub.com/getsentry/sentry-go v0.30.0\n)\n"],
    ["Cargo.toml", '[dependencies]\nsentry = "0.35"'],
    ["composer.json", '{"require": {"sentry/sentry-laravel": "^4"}}'],
  ])("%s with %s counts", (path, content) => {
    put(path, content);
    expect(keys()).toEqual([KEY]);
  });

  test.each([
    ["package.json", '{"devDependencies": {"@sentry/cli": "2", "@sentry/vite-plugin": "3"}}'],
    ["package.json", '{"description": "@sentry/node", "dependencies": []}'],
    ["package.json", "{"],
    ["package.json", `{"dependencies": {"@sentry/node": "9"}}${" ".repeat(1024 * 1024)}`],
    ["requirements.txt", "# sentry-sdk\nsentry-sdk-extra\n"],
    ["pyproject.toml", '[project]\nname = "sentry-sdk"'],
    ["go.mod", "require github.com/getsentry/sentry-go v0.30.0 // indirect\n"],
    ["examples/demo/package.json", '{"dependencies": {"@sentry/node": "9"}}'],
  ])("%s with other content does not", (path, content) => {
    put(path, content);
    expect(keys()).toEqual([]);
  });

  test("a monitor covers it, enabled or not, and so does having none in this mode", () => {
    put("package.json", '{"dependencies": {"@sentry/node": "9"}}');
    configure(`${MONITOR}\nenabled = false`);
    expect(keys()).toEqual([]);
    useWorkspace(`[workspace]\nmode = "automations_only"\n${toml("web")}`);
    put("package.json", '{"dependencies": {"@sentry/node": "9"}}');
    expect(keys()).toEqual([]);
  });

  test("manifests behind a symlink are not read, and manual_only repositories are left out", () => {
    const outside = mkdtempSync(join(tmpdir(), "advisor-outside-"));
    try {
      writeFileSync(join(outside, "package.json"), '{"dependencies": {"@sentry/node": "9"}}');
      put("README.md", "x");
      const base = join(fixture.workspaceDir, "worktrees", "web", "base");
      symlinkSync(join(outside, "package.json"), join(base, "package.json"));
      symlinkSync(outside, join(base, "apps"));
      expect(keys()).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    useWorkspace(`${toml("api", "web")}manual_only = true\n`);
    put("package.json", '{"dependencies": {"@sentry/node": "9"}}');
    expect(keys()).toEqual([]);
  });
});

describe("sentry-unmonitored when a repository cannot be judged", () => {
  const KEY = "sentry-unmonitored:web";
  const SDK = '{"dependencies": {"@sentry/node": "9"}}';
  const PLAIN = '{"dependencies": {"react": "19"}}';
  const monitor = (repo: string) =>
    configure(
      `[[error_monitors]]\nid = "${repo}"\nprovider = "sentry"\nrepo = "${repo}"\norganization = "acme"\nproject = "${repo}"`,
    );
  /** The status after another daily pass, which also stores it. */
  const nextStatus = () => {
    storeEvaluation(fixture.target);
    return statusOf(KEY);
  };
  beforeEach(() => {
    put("package.json", SDK);
    put("package.json", PLAIN, "api");
    storeEvaluation(fixture.target);
    expect(statusOf(KEY)).toBe("open");
  });

  test("a missing checkout, or a file in its place, keeps it", () => {
    rmSync(checkoutDir(), { recursive: true });
    expect(nextStatus()).toBe("open");
    writeFileSync(checkoutDir(), "not a directory");
    expect(nextStatus()).toBe("open");
    rmSync(checkoutDir());
    put("package.json", PLAIN);
    expect(nextStatus()).toBe("resolved");
  });

  test.each([
    ["package.json", "{"],
    ["package.json", `${PLAIN}${" ".repeat(1024 * 1024)}`],
    ["pyproject.toml", "[project"],
    ["Cargo.toml", "= 1"],
    ["composer.json", "[]"],
    ["packages/shop/package.json", "{"],
  ])("%s that cannot be read or parsed keeps it, until it can", (path, content) => {
    put("package.json", PLAIN);
    put(path, content);
    expect(nextStatus()).toBe("open");
    rmSync(join(checkoutDir(), path));
    expect(nextStatus()).toBe("resolved");
  });

  test("a symlink in place of a manifest or a folder of packages keeps it", () => {
    put("package.json", PLAIN);
    for (const path of ["pyproject.toml", "apps", "packages/shop"]) {
      mkdirSync(join(checkoutDir(), "packages"), { recursive: true });
      symlinkSync(tmpdir(), join(checkoutDir(), path));
      expect(nextStatus()).toBe("open");
      rmSync(join(checkoutDir(), path));
    }
    expect(nextStatus()).toBe("resolved");
  });

  test("more packages than are read keep it", () => {
    put("package.json", PLAIN);
    for (let i = 0; i <= 100; i++)
      mkdirSync(join(checkoutDir(), "packages", `p${i}`), { recursive: true });
    expect(nextStatus()).toBe("open");
    rmSync(join(checkoutDir(), "packages", "p0"), { recursive: true });
    expect(nextStatus()).toBe("resolved");
  });

  test("an unreadable manifest that git ignores says nothing", () => {
    put("package.json", "{");
    put(".gitignore", "package.json\n");
    expect(nextStatus()).toBe("resolved");
  });

  test("another manifest that lists an SDK is enough", () => {
    put("package.json", "{");
    put("requirements.txt", "sentry-sdk\n");
    expect(read()).toMatchObject([
      { key: KEY, detail: expect.stringContaining("requirements.txt") },
    ]);
  });

  test.each([
    ["has no checkout", () => rmSync(checkoutDir("api"), { recursive: true })],
    ["cannot be parsed", () => put("package.json", "{", "api")],
  ])("a monitor resolves it while another repository %s", (_, breakApi) => {
    breakApi();
    expect(nextStatus()).toBe("open");
    monitor("web");
    expect(nextStatus()).toBe("resolved");
  });

  test("a monitor resolves it while its own manifest cannot be read", () => {
    put("package.json", "{");
    expect(nextStatus()).toBe("open");
    monitor("web");
    expect(nextStatus()).toBe("resolved");
  });

  test("dropping the SDK or the repository resolves it while another cannot be judged", () => {
    rmSync(checkoutDir("api"), { recursive: true });
    put("package.json", PLAIN);
    expect(nextStatus()).toBe("resolved");
    put("package.json", SDK);
    expect(nextStatus()).toBe("open");
    writeFileSync(join(fixture.workspaceDir, "workspace.toml"), toml("api"));
    expect(nextStatus()).toBe("resolved");
  });

  test("only the repository that cannot be judged keeps its suggestion", () => {
    const API = "sentry-unmonitored:api";
    put("package.json", SDK, "api");
    storeEvaluation(fixture.target);
    rmSync(checkoutDir("api"), { recursive: true });
    put("package.json", PLAIN);
    expect(nextStatus()).toBe("resolved");
    expect(statusOf(API)).toBe("open");
  });

  test("unknown opens nothing, neither a new one nor a resolved one", () => {
    put("package.json", PLAIN);
    expect(nextStatus()).toBe("resolved");
    put("package.json", "{");
    put("package.json", "{", "api");
    expect(nextStatus()).toBe("resolved");
    expect(keys()).toEqual([]);
  });

  test("a repository that can be read is still suggested next to one that cannot", () => {
    rmSync(checkoutDir(), { recursive: true });
    put("package.json", SDK, "api");
    expect(keys().sort()).toEqual(["sentry-unmonitored:api", KEY]);
  });

  test("dismissing and reopening it works meanwhile", () => {
    put("package.json", "{");
    expect(setAdvisorStatus(fixture.target, KEY, { status: "dismissed" }).ok).toBe(true);
    expect(nextStatus()).toBe("dismissed");
    expect(setAdvisorStatus(fixture.target, KEY, { status: "open" })).toMatchObject({
      opportunity: { status: "open" },
    });
  });
});

describe("packs from code host numbers", () => {
  test("a repository without a checkout gets one", () => {
    storeCi(3);
    expect(existsSync(checkoutDir())).toBe(false);
    expect(read()).toMatchObject([
      { key: RED, status: "open", action: { kind: "add_pack", packId: "ci-red-fixer" } },
    ]);
  });

  test("unknown evidence keeps it, and evidence that no longer holds resolves it", () => {
    storeCi(3);
    storeEvaluation(fixture.target);
    storeCi(null);
    storeEvaluation(fixture.target);
    expect(statusOf(RED)).toBe("open");
    storeCi(2);
    storeEvaluation(fixture.target);
    expect(statusOf(RED)).toBe("resolved");
  });
});

describe("one repository alone, as setup asks", () => {
  const SECURITY = "pack:dependency-security:web";
  const UNKNOWN: HostActivity = { ci: null, passedOnRerun: null, reviews: null, cliReady: null };
  const focused = (hostActivity?: HostActivity) => {
    const focus = { repo: "web", ...(hostActivity ? { hostActivity } : {}) };
    const report = readOpportunities(fixture.target, { all: true, focus });
    return {
      listed: report.opportunities?.map(({ key, status }) => [key, status]),
      more: report.moreOpportunities,
    };
  };

  test("a stored opportunity of the repository does not cost its suggestions", () => {
    put("bun.lock", "x");
    storeEvaluation(fixture.target);
    expect(statusOf(SECURITY)).toBe("open");
    storeCi(3);
    expect(focused()).toEqual({
      listed: [
        [RED, "open"],
        [SECURITY, "open"],
      ],
      more: 0,
    });
  });

  test("an unknown pack stays open; other repositories and checks are not listed", () => {
    storeCi(3);
    put("bun.lock", "x", "api");
    put("package.json", '{"dependencies": {"@sentry/node": "9"}}');
    storeEvaluation(fixture.target);
    storeCi(null);
    // All three are stored and open for the whole workspace.
    expect(keys().sort()).toEqual([RED, "pack:dependency-security:api", "sentry-unmonitored:web"]);
    const onlyRed = { listed: [[RED, "open"]], more: 0 };
    expect(focused()).toEqual(onlyRed);
    // Also when setup's own lookup could not tell either.
    expect(focused(UNKNOWN)).toEqual(onlyRed);
  });
});

test("unknown keys match whole keys, and unknown checks the part before the colon", () => {
  const stored = [RED, "pack:ci-red-fixer:web-app", "quiet-repo:web", "repeated-task:web:1"].map(
    (key) => ({
      key,
      status: "open" as const,
      repo: "web",
      title: key,
      detail: key,
      action: { kind: "open_docs" as const },
      firstSeenAt: NOW,
      lastSeenAt: NOW,
    }),
  );
  const unknown = { keys: new Set([RED, "repeated-task"]), checks: new Set(["quiet-repo", RED]) };
  const merged = mergeOpportunities([], stored, NOW, (key) => matchesUnknown(key, unknown));
  expect(merged.map(({ status }) => status)).toEqual(["open", "resolved", "open", "resolved"]);
});

describe("repeated-task", () => {
  let next = 0;
  const queue = (title: string, ago: number, row: Record<string, string | number | null> = {}) => {
    const taskKey = `local-task-${++next}`;
    fixture.insert("injected_tasks", {
      task_key: taskKey,
      repo: "web",
      title,
      task_file: join(fixture.workspaceDir, "none.md"),
      actor: "local:add",
      status: "done",
      created_at: NOW - ago,
      finished_at: NOW - ago + HOUR,
      ...row,
    });
    return taskKey;
  };
  /** Three that count, one each week; a fourth makes an opportunity. */
  const queueThree = () => {
    queue("Update the changelog", 8 * DAY);
    queue("update the changelog!", 15 * DAY, { actor: "dashboard:local" });
    queue("Update the changelog (2026-10-01)", 22 * DAY, { actor: "dashboard:me@acme.dev" });
  };

  test("fires at four, not at three, and names the title and count", () => {
    queueThree();
    expect(keys()).toEqual([]);
    queue("Update the  changelog", DAY);
    const [opportunity, ...rest] = read();
    expect(rest).toEqual([]);
    expect(opportunity).toMatchObject({
      repo: "web",
      title: 'Run "Update the changelog" on a schedule',
      action: { kind: "open_docs" },
      docsPath: "/docs/code/automations",
    });
    expect(opportunity?.key).toMatch(/^repeated-task:web:[0-9a-f]{10}$/);
    expect(opportunity?.detail).toContain("queued by hand 4 times for web in the last 60 days");
  });

  test("the fourth must be within 60 days and on the same repository", () => {
    queueThree();
    queue("Update the changelog", 60 * DAY + 1);
    queue("Update the changelog", DAY, { repo: "api" });
    queue("Update the changelog", DAY, { repo: "gone" });
    expect(keys()).toEqual([]);
    queue("Update the changelog", 60 * DAY);
    expect(keys()).toHaveLength(1);
  });

  test.each([
    ["delegated by a run", { parent_run_id: 7 }],
    ["with a dependency", { depends_on: '["local-other"]' }],
    ["of a plan", { idempotency_key: "plan:p1:a" }],
    ["from an assistant's proposal", { idempotency_key: "proposal:p1" }],
    ["applied automatically", { actor: "dashboard:local (auto-apply)" }],
    ["from another actor", { actor: "supervisor" }],
    ["that failed, so the next is a retry", { status: "failed" }],
    ["that was cancelled", { status: "cancelled" }],
  ])("a task %s does not count", (_name, row) => {
    queueThree();
    queue("Update the changelog", DAY, row);
    expect(keys()).toEqual([]);
  });

  test("records that outlive the queue row exclude a task too", () => {
    initPlanSchema(fixture.db);
    const exclude: ((taskKey: string) => void)[] = [
      (task_key) =>
        void fixture.insert("plan_events", {
          plan_id: "p",
          at: NOW - DAY,
          kind: "enqueued",
          actor: "local:add",
          detail: JSON.stringify({ tasks: [{ localId: "a", taskKey: task_key }] }),
        }),
      (task_key) =>
        void fixture.insert("plan_events", {
          plan_id: "p",
          at: NOW - DAY,
          kind: "supervisor_add_task",
          actor: "supervisor",
          detail: JSON.stringify({ taskKey: task_key, localId: "b" }),
        }),
      (task_key) =>
        void fixture.insert("run_suggestions", {
          run_id: 1,
          suggestion_id: "1-0",
          kind: "task",
          title: "t",
          body: "b",
          task_key,
          acted_at: NOW - DAY,
        }),
      (task_key) =>
        void fixture.insert("run_outputs", {
          run_id: 1,
          kind: "injected_task",
          ref_key: task_key,
          data: "{}",
          created_at: NOW - DAY,
        }),
      (task_key) => void fixture.run({ task_key, automation_id: "nightly" }),
    ];
    queueThree();
    for (const add of exclude) add(queue("Update the changelog", DAY));
    expect(keys()).toEqual([]);
    queue("Update the changelog", DAY);
    expect(keys()).toHaveLength(1);
  });

  test("numbered or dated tasks of a plan or an automation do not fire", () => {
    for (let i = 1; i <= 6; i++) {
      queue(`Migrate the billing module, part ${i}`, i * DAY, {
        idempotency_key: `plan:p1:t${i}`,
      });
      queue(`Review the logs of 2026-11-0${i}`, i * DAY, { parent_run_id: i });
    }
    expect(keys()).toEqual([]);
  });

  test("the numbered parts of one job, queued on one day, count once", () => {
    for (let i = 1; i <= 4; i++) queue(`Migrate the billing module, part ${i}`, HOUR + i);
    expect(keys()).toEqual([]);
    for (let i = 1; i <= 4; i++) queue(`Publish release notes ${i}`, i * DAY);
    expect(read().map(({ title }) => title)).toEqual([
      'Run "Publish release notes 1" on a schedule',
    ]);
  });

  test("tasks pruned from the queue still count once the worker noted them", () => {
    queueThree();
    storeEvaluation(fixture.target);
    const store = new InjectedTaskStore(fixture.dbPath);
    expect(store.pruneSettled(0, NOW)).toBe(3);
    store.close();
    queue("Update the changelog", 0);
    expect(keys()).toHaveLength(1);
    // The oldest leaves the 60 days.
    expect(keys(NOW + 39 * DAY)).toEqual([]);
  });

  describe("with the keys the queue derives from titles, which it reuses after a prune", () => {
    const RETENTION = 30 * DAY;
    const TITLE = "Update the changelog";
    let store: InjectedTaskStore;
    beforeEach(() => {
      store = new InjectedTaskStore(fixture.dbPath);
    });
    afterEach(() => store.close());

    const settle = ({ id }: { id: number }) => {
      expect(store.claimNext()?.id).toBe(id);
      store.finish(id, "done");
    };
    const add = () => {
      const { task } = enqueueInjectedTask(store, fixture.workspaceDir, {
        repo: "web",
        title: TITLE,
        body: "",
      });
      settle(task);
      return task.taskKey;
    };
    /** The worker's daily pass and prune, from day `from` up to and including day `to`. */
    const workerRuns = (from: number, to: number) => {
      for (let day = from; day <= to; day++) {
        setSystemTime(new Date(NOW + day * DAY + HOUR));
        storeEvaluation({ ...fixture.target, now: Date.now() });
        store.pruneSettled(RETENTION);
      }
    };

    test("one task every 15 days fires at the fourth", () => {
      const taskKeys: string[] = [];
      for (const day of [0, 15, 30, 45]) {
        expect(keys(Date.now())).toEqual([]);
        setSystemTime(new Date(NOW + day * DAY));
        // The third takes the first one's key: that one was pruned on day 30.
        if (day === 30) store.pruneSettled(RETENTION - HOUR);
        taskKeys.push(add());
        // Read live, before the worker notes it.
        if (day === 45) expect(keys(Date.now())).toHaveLength(1);
        workerRuns(day, day + 14);
      }
      expect(new Set(taskKeys).size).toBeLessThan(4);
      expect(keys(Date.now())).toHaveLength(1);
    });

    test("a plan's task never counts, and a later task with its key does", () => {
      const plans = new PlanStore(fixture.dbPath);
      const plan = plans.create({
        title: "Release",
        goal: "Ship it",
        contract: "",
        createdBy: "local:add",
        tasks: [{ localId: "a", title: TITLE, brief: "Do it.", repo: "web", dependsOn: [] }],
      });
      plans.close();
      const enqueued = enqueuePlan({
        workspaceDir: fixture.workspaceDir,
        planId: plan.id,
        actor: "local:add",
      });
      if (!enqueued.ok) throw new Error(enqueued.error);
      const planKey = enqueued.tasks[0]!.taskKey;
      settle(store.getByTaskKey(planKey)!);
      // As when the queue releases the key: only the plan's own record is left.
      fixture.db.run("UPDATE injected_tasks SET idempotency_key = NULL");
      workerRuns(0, 31);

      setSystemTime(new Date(NOW + 32 * DAY));
      expect(add()).toBe(planKey);
      for (const day of [33, 34]) {
        setSystemTime(new Date(NOW + day * DAY));
        add();
      }
      workerRuns(34, 34);
      // The plan's task is within the 60 days, and would be the fourth.
      expect(keys(Date.now())).toEqual([]);
      add();
      expect(keys(Date.now())).toHaveLength(1);
    });
  });

  test("a database that predates the needed columns keeps the stored state", () => {
    queueThree();
    queue("Update the changelog", DAY);
    storeEvaluation(fixture.target);
    fixture.db.run("ALTER TABLE injected_tasks RENAME COLUMN depends_on TO old_depends_on");
    // Noting today's tasks fails; the opportunities were stored before that.
    expect(() => storeEvaluation(fixture.target)).toThrow("depends_on");
    expect(read()).toMatchObject([{ status: "open" }]);
  });

  test("a check that throws keeps its own, while the others resolve theirs", () => {
    queueThree();
    queue("Update the changelog", DAY);
    put("package.json", '{"dependencies": {"@sentry/node": "9"}}');
    put("package.json", "{}", "api");
    storeEvaluation(fixture.target);
    expect(keys()).toHaveLength(2);
    fixture.db.run("ALTER TABLE injected_tasks RENAME COLUMN depends_on TO old_depends_on");
    put("package.json", "{}");
    expect(read(true).map(({ key, status }) => [key.slice(0, key.indexOf(":")), status])).toEqual([
      ["repeated-task", "open"],
      ["sentry-unmonitored", "resolved"],
    ]);
  });

  test.each([
    ["Release notes for PROJ-12", "release notes for"],
    ["Triage flaky tests 3 Nov 2026", "triage flaky tests"],
    ["Triage flaky tests, November 3rd", "triage flaky tests"],
    ["Triage flaky tests (week 45, Monday)", "triage flaky tests week"],
    ["Update dependencies 2026-11-20", "update dependencies"],
    ["Close acme/web#12 as a duplicate", "close as a duplicate"],
    ["Check the utf-8 export for v1.2.3", "check the utf export for"],
    ["Users may export oauth2 tokens", "users may export oauth2 tokens"],
    ["Fix bug 12", null],
    ["Implement PROJ-12", null],
    ["Cleanup", null],
  ])("normalizes %j to %j", (title, normalized) => {
    expect(normalizeTaskTitle(title)).toBe(normalized);
  });
});

describe("quiet-repo", () => {
  const KEY = "quiet-repo:web";
  /** The worker's daily pass on `count` days in a row, the first `first` days ago. */
  const workerDays = (first: number, count: number, lateBy = 0) => {
    for (let day = 0; day < count; day++) {
      storeEvaluation({ ...fixture.target, now: NOW - (first - day) * DAY + lateBy });
    }
  };
  const otherRuns = (count = 5) => fixture.runs(count, { repo: "api", ago: 2 * DAY });

  test("fires at 14 days registered, 7 worker days and 5 other runs", () => {
    workerDays(14, 7);
    otherRuns();
    expect(read()).toMatchObject([
      {
        key: KEY,
        repo: "web",
        title: "Give web some work",
        detail:
          "web had no runs in the last 30 days, while the worker did 5 in other repositories. " +
          "Queue a task with `devintern worker add --repo web`, route tickets to it, or schedule an automation there.",
        action: { kind: "open_docs" },
        docsPath: "/docs/code/delegation",
      },
    ]);
  });

  test("not when registered a moment less than 14 days", () => {
    workerDays(14, 7, 1);
    otherRuns();
    expect(keys()).toEqual([]);
  });

  test("not when the worker ran on only 6 days", () => {
    workerDays(14, 6);
    otherRuns();
    expect(keys()).toEqual([]);
  });

  test("not with only 4 other runs; manual ones and unregistered repositories do not count", () => {
    workerDays(14, 7);
    otherRuns(4);
    fixture.run({ repo: "api", origin: "manual" });
    fixture.run({ repo: "acme/elsewhere" });
    fixture.run({});
    expect(keys()).toEqual([]);
    fixture.run({ repo: "acme/api", origin: "ci_fix" });
    expect(keys()).toEqual([KEY]);
  });

  test.each(["web", "acme/web", "Acme/Web"])("a run recorded for %s ends it", (repo) => {
    workerDays(14, 7);
    otherRuns();
    const id = fixture.run({ repo, ago: 30 * DAY + 1 });
    expect(keys()).toEqual([KEY]);
    fixture.db.run("UPDATE runs SET started_at = ? WHERE id = ?", [NOW - 30 * DAY, id]);
    expect(keys()).toEqual([]);
  });

  test("gives way to a pack for the repository, also a dismissed one", () => {
    workerDays(14, 7);
    otherRuns();
    expect(keys()).toEqual([KEY]);
    put("bun.lock", "x");
    const pack = "pack:dependency-security:web";
    expect(keys()).toEqual([pack]);
    expect(setAdvisorStatus(fixture.target, pack, { status: "dismissed" }).ok).toBe(true);
    expect(keys()).toEqual([]);
  });

  test("gives way to an open pack that is unknown now, not to one that is resolved", () => {
    workerDays(14, 7);
    otherRuns();
    // Unknown alone, without an open opportunity, hides nothing.
    storeCi(null);
    expect(keys()).toEqual([KEY]);
    storeCi(3);
    storeEvaluation(fixture.target);
    storeCi(null);
    expect(keys()).toEqual([RED]);
    storeCi(0);
    expect(keys()).toEqual([KEY]);
  });
});

test("packs come first, and a repository gets one before another gets two", () => {
  useWorkspace(toml("web", "api", "site"));
  const sentry = '{"dependencies": {"@sentry/node": "9"}}';
  put("package.json", sentry, "web");
  put("package.json", sentry, "api");
  put("go.sum", "x", "api");
  put("go.sum", "x", "site");
  const report = readAdvisor(fixture.target);
  expect(report.opportunities?.map(({ key }) => key)).toEqual([
    "pack:dependency-security:api",
    "pack:dependency-security:site",
    "sentry-unmonitored:web",
  ]);
  expect(report.moreOpportunities).toBe(1);
});

test("the CLI prints the guide instead of a command, and a dismissal is for good", () => {
  put("package.json", '{"dependencies": {"@sentry/node": "9"}}');
  const key = "sentry-unmonitored:web";
  let stdout = "";
  const io = { stdout: (text: string) => (stdout += text), stderr: () => {} };
  runWorkerReadCommand("advise", ["--workspace", fixture.workspaceDir], io);
  expect(stdout).toContain("Docs: https://devintern.com/docs/code/sentry-integration");
  expect(stdout).toContain(`Key:  ${key}`);
  expect(stdout).not.toContain("Add:  ");
  expect(setAdvisorStatus(fixture.target, key, { status: "fixed" })).toEqual({
    ok: false,
    reason: "not_a_problem",
  });
  expect(setAdvisorStatus(fixture.target, key, { status: "dismissed" })).toMatchObject({
    opportunity: { key, status: "dismissed" },
  });
  storeEvaluation(fixture.target);
  expect(keys()).toEqual([]);
  expect(setAdvisorStatus(fixture.target, key, { status: "open" }).ok).toBe(true);
  expect(keys()).toEqual([key]);
});
