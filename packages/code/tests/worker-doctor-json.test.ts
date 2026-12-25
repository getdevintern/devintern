import { describe, expect, test } from "bun:test";

import type { ReadinessCheck } from "../src/lib/observability/readiness";
import {
  buildWorkerDoctorReport,
  readinessExitCode,
  WORKER_DOCTOR_JSON_SCHEMA,
} from "../src/lib/observability/readiness-json";
import { workSourcesCheck } from "../src/lib/observability/work-sources-readiness";
import { workerDoctorClosingLine } from "../src/lib/observability/worker-readiness";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";

const options = { workspaceDir: "/home/u/.devintern", offline: false, env: {}, home: "/home/u" };
const ok = (id: string, label = id): ReadinessCheck => ({
  id,
  label,
  status: "ok",
  detail: "fine",
});

const repoPlan = (name: string) => ({ name }) as never;
const withRepos = (...names: string[]) => ({
  ...options,
  plan: { repos: names.map(repoPlan) } as never,
});

describe("try-first-task", () => {
  test("is the last step when setup is ready or complete and a repository exists", () => {
    const ready = buildWorkerDoctorReport([ok("repo")], withRepos("app"));
    expect(ready.nextSteps.map((step) => step.id)).toEqual(["service", "try-first-task"]);
    const step = ready.nextSteps[1]!;
    expect(step.command).toContain("devintern worker add --title");
    expect(step.command).not.toContain("--repo");

    const complete = buildWorkerDoctorReport(
      [{ ...ok("worker"), detail: "running (pid 42)" }],
      withRepos("app", "web"),
    );
    expect(complete.setup).toBe("complete");
    expect(complete.nextSteps.map((s) => s.id)).toEqual(["try-first-task"]);
    expect(complete.nextSteps[0]?.command).toContain("--repo app");
  });

  test.each([
    { name: "0 matches", matches: [0], offered: true },
    { name: "1 match", matches: [1], offered: false },
    { name: "matches in one of two sources", matches: [0, 3], offered: false },
    { name: "an unknown count", matches: [undefined], offered: true },
  ])("with $name is offered: $offered", ({ matches, offered }) => {
    const queries = matches.map((count) => ({ ...ok("query"), matches: count }));
    const report = buildWorkerDoctorReport(queries, withRepos("app"));
    expect(report.nextSteps.some((step) => step.id === "try-first-task")).toBe(offered);
  });

  test("is absent without a repository, and for action_required and not_ready", () => {
    expect(buildWorkerDoctorReport([ok("repo")], options).nextSteps.map((s) => s.id)).toEqual([
      "service",
    ]);
    const action = buildWorkerDoctorReport(
      [{ id: "entitlement", label: "License", status: "action", detail: "sign in" }],
      withRepos("app"),
    );
    expect(action.setup).toBe("action_required");
    const failed = buildWorkerDoctorReport(
      [{ id: "repo", label: "Repo", status: "fail", detail: "no access" }],
      withRepos("app"),
    );
    expect(failed.setup).toBe("not_ready");
    for (const report of [action, failed]) {
      expect(report.nextSteps.map((s) => s.id)).not.toContain("try-first-task");
    }
  });
});

describe("buildWorkerDoctorReport", () => {
  test("ready: success, exit 0, checks use the init shape, the service is offered", () => {
    const report = buildWorkerDoctorReport([ok("repo", "Repository access")], options);
    expect(report).toMatchObject({
      schema: WORKER_DOCTOR_JSON_SCHEMA,
      version: 1,
      result: "success",
      workspaceDir: "/home/u/.devintern",
      offline: false,
      checks: [{ name: "repo", label: "Repository access", status: "pass", message: "fine" }],
    });
    expect(readinessExitCode(report.result)).toBe(0);
    expect(report.setup).toBe("ready");
    // Only the background service: a foreground `devintern worker` would block an agent.
    expect(report.nextSteps).toEqual([
      {
        id: "service",
        message: expect.stringContaining("background service"),
        command: "devintern worker service install --json",
      },
    ]);
  });

  test("no service manager: run-foreground replaces service and the summary says so", () => {
    const report = buildWorkerDoctorReport([ok("repo")], {
      ...options,
      serviceUnavailable: "no systemd user session is running (x)",
    });
    expect(report.setup).toBe("ready");
    expect(report.summary).not.toContain("background service)");
    expect(report.summary).toContain("foreground");
    expect(report.nextSteps.map((step) => step.id)).toEqual(["run-foreground"]);
    expect(report.nextSteps[0]).toMatchObject({
      command: "devintern worker",
      message: expect.stringContaining("no systemd user session is running (x)"),
    });
  });

  test("a running worker gets no start step and setup: complete", () => {
    const report = buildWorkerDoctorReport(
      [{ ...ok("worker", "Worker"), detail: "running (pid 42)" }],
      options,
    );
    expect(report.nextSteps).toEqual([]);
    expect(report.setup).toBe("complete");
    expect(report.summary).toBe("every check passed and the worker is running (pid 42).");
  });

  test("an unverifiable worker (sandbox) gets check-worker, not the service step", () => {
    const worker: ReadinessCheck = {
      id: "worker",
      label: "Worker",
      status: "warn",
      detail: "unknown (cannot verify from this sandbox)",
      hint: "Run `devintern worker status` on the host to see whether a worker is running",
    };
    const report = buildWorkerDoctorReport([ok("repo"), worker], options);
    expect(report.result).toBe("success");
    expect(report.setup).toBe("ready");
    expect(report.summary).not.toContain("start the worker");
    expect(report.summary).toContain("every check passed (1 warning)");
    expect(report.summary).toContain("devintern worker status");
    expect(report.nextSteps.map((step) => step.id)).toEqual(["check-worker"]);
    expect(report.nextSteps[0]).toEqual({
      id: "check-worker",
      message: expect.stringContaining("only if no worker is running there"),
      command: "devintern worker status --json",
    });
    const custom = buildWorkerDoctorReport([worker], { ...options, workspaceDir: "/srv/ws" });
    expect(custom.nextSteps).toEqual([
      expect.objectContaining({
        id: "check-worker",
        command: "devintern worker status --json --workspace /srv/ws/workspace.toml",
      }),
    ]);
  });

  test("no worker row: the service step and a start-the-worker summary remain", () => {
    const report = buildWorkerDoctorReport([ok("repo")], options);
    expect(report.nextSteps.map((step) => step.id)).toEqual(["service"]);
    expect(report.summary).toBe(
      "every check passed; start the worker (background service) to finish setup.",
    );
  });

  test("an unverifiable worker alongside a blocking check gets neither check-worker nor service", () => {
    const worker: ReadinessCheck = {
      id: "worker",
      label: "Worker",
      status: "warn",
      detail: "unknown (cannot verify from this sandbox)",
    };
    const failing = buildWorkerDoctorReport(
      [{ id: "query", label: "Task query", status: "fail", detail: "bad JQL" }, worker],
      options,
    );
    expect(failing.result).toBe("failure");
    const failingIds = failing.nextSteps.map((step) => step.id);
    expect(failingIds).not.toContain("check-worker");
    expect(failingIds).not.toContain("service");

    const signIn = buildWorkerDoctorReport(
      [
        {
          id: "entitlement",
          label: "Automation entitlement",
          status: "action",
          detail: "Not started",
        },
        worker,
      ],
      options,
    );
    expect(signIn.result).toBe("action_required");
    expect(signIn.nextSteps.map((step) => step.id)).toEqual(["sign-in"]);
  });

  test("only sign-in left: action_required, exit 2, runnable sign-in command", () => {
    const report = buildWorkerDoctorReport(
      [
        {
          id: "entitlement",
          label: "Automation entitlement",
          status: "action",
          detail: "Not started",
          hint: "Run it",
        },
      ],
      options,
    );
    expect(report.result).toBe("action_required");
    expect(readinessExitCode(report.result)).toBe(2);
    expect(report.checks[0]).toMatchObject({ status: "action", hint: "Run it" });
    expect(report.nextSteps).toHaveLength(1);
    expect(report.nextSteps[0]).toMatchObject({
      id: "sign-in",
      command: "devintern worker login github --no-wait --json",
    });
    expect(report.setup).toBe("action_required");
    expect(report.code).toBeUndefined();
  });

  test("a failed harness is a failure (exit 1) with install-agent and no start or service", () => {
    const report = buildWorkerDoctorReport(
      [
        { id: "harness", label: "Agent harness", status: "fail", detail: "missing" },
        { id: "repo", label: "Repository access", status: "warn", detail: "slow" },
      ],
      { ...options, env: { AGENT_HARNESS: "codex" }, which: () => "/usr/bin/npm" },
    );
    expect(report.result).toBe("failure");
    expect(readinessExitCode(report.result)).toBe(1);
    expect(report.code).toBe("agent_missing");
    expect(report.setup).toBe("not_ready");
    expect(report.nextSteps.map((step) => step.id)).toEqual(["install-agent"]);
    expect(report.nextSteps[0]?.command).toBe("npm install -g @openai/codex");
  });

  test("failures get check-specific fixes, not `worker doctor`", () => {
    const report = buildWorkerDoctorReport(
      [
        { id: "query", label: "Task query", status: "fail", detail: "bad JQL", hint: "Fix it" },
        {
          id: "credentials",
          label: "Tracker credentials",
          status: "fail",
          detail: "jira: 401",
        },
        {
          id: "repo",
          label: "Repository access",
          status: "fail",
          detail: "GITHUB_TOKEN can read acme/app but cannot push",
        },
      ],
      options,
    );
    expect(report.code).toBe("query_rejected");
    expect(report.nextSteps).toEqual([
      {
        id: "fix-query",
        message: "Task query: bad JQL. Fix it. Re-run setup with a query the tracker accepts",
        command: "devintern worker init --non-interactive --yes --task-query '<query>' --json",
      },
      {
        id: "fix-credentials",
        message: expect.stringContaining("Tracker credentials: jira: 401"),
        command: "devintern worker init --non-interactive --yes --env-file <path> --json",
      },
      {
        id: "fix-repo-access",
        message: expect.stringContaining(
          "Contents, Pull requests, and Issues set to Read and write",
        ),
        command: "https://github.com/settings/personal-access-tokens",
        url: "https://github.com/settings/personal-access-tokens",
      },
    ]);
    for (const step of report.nextSteps) expect(step.command).not.toBe("devintern worker doctor");
  });

  test("a non-default workspace names itself in every command", () => {
    const report = buildWorkerDoctorReport(
      [
        {
          id: "entitlement",
          label: "Automation entitlement",
          status: "action",
          detail: "Not started",
        },
      ],
      { ...options, workspaceDir: "/srv/ws" },
    );
    expect(report.nextSteps[0]?.command).toBe(
      "devintern worker login --workspace /srv/ws/workspace.toml github --no-wait --json",
    );
    const ready = buildWorkerDoctorReport([ok("repo")], { ...options, workspaceDir: "/srv/ws" });
    expect(ready.nextSteps[0]?.command).toBe(
      "DEVINTERN_WORKSPACE_DIR=/srv/ws devintern worker service install --json",
    );
  });
});

describe("nothing to pick up", () => {
  const sources = (tracker: string, extra = "") =>
    workSourcesCheck(
      parseWorkspaceConfig(
        `[defaults]\ntracker = "${tracker}"\n${extra}\n[[repos]]\nname = "app"\nremote = "git@github.com:acme/app.git"\n`,
        "workspace.toml",
      ),
      "/srv/ws",
    );
  const signIn: ReadinessCheck = {
    id: "entitlement",
    label: "Automation entitlement",
    status: "action",
    detail: "Not started",
  };
  const github: ReadinessCheck = {
    id: "repo",
    label: "Repository access",
    status: "action",
    nextStep: { id: "github_authorize", message: "m", command: "c" },
  };

  test("the summary and next steps name the query next to the sign-in", () => {
    const checks = [sources("markdown"), github, signIn];
    const report = buildWorkerDoctorReport(checks, options);
    expect(report.result).toBe("action_required");
    expect(report.summary).toBe(
      "only signing in, connecting GitHub, and setting the missing ready-tasks query are left; nothing is broken.",
    );
    expect(report.nextSteps.map((step) => step.id)).toEqual([
      "fix-query",
      "sign-in",
      "github_authorize",
    ]);
    expect(report.nextSteps[0]?.command).toBe(
      "DEVINTERN_WORKSPACE_DIR=/srv/ws devintern worker init --non-interactive --yes --task-query 'status=todo' --json",
    );
    // The check shape stays as it is: the step is only in `nextSteps`.
    expect(report.checks[0]).not.toHaveProperty("nextStep");
    expect(
      workerDoctorClosingLine(checks, { hasFailures: false, hasWarnings: true, hasActions: true }),
    ).toContain("The ready-tasks query is missing too");
  });

  test("a ready setup and a failed one say it too, after the fixes", () => {
    const ready = buildWorkerDoctorReport([sources("github")], options);
    expect(ready.result).toBe("success");
    expect(ready.setup).toBe("ready");
    expect(ready.summary).toContain("The ready-tasks query is missing");
    expect(ready.nextSteps.map((step) => step.id)).toEqual(["fix-query", "service"]);
    const failed = buildWorkerDoctorReport(
      [sources("github"), { id: "harness", label: "Agent harness", status: "fail" }],
      options,
    );
    expect(failed.summary).toContain("The ready-tasks query is missing");
    expect(failed.nextSteps.map((step) => step.id)).toEqual(["install-agent", "fix-query"]);
  });

  test("a tracker without a default query gets a command without a placeholder", () => {
    const step = buildWorkerDoctorReport([sources("asana")], options).nextSteps[0];
    expect(step?.id).toBe("fix-query");
    expect(step?.message).toContain("[defaults].task_query in /srv/ws/workspace.toml");
    expect(step?.command).toBe("devintern worker doctor --json --workspace /srv/ws/workspace.toml");
  });

  test("a workspace with a query is unchanged", () => {
    const report = buildWorkerDoctorReport(
      [sources("markdown", 'task_query = "status=todo"'), signIn],
      options,
    );
    expect(report.summary).toBe("only signing in is left; nothing is broken.");
    expect(report.nextSteps.map((step) => step.id)).toEqual(["sign-in"]);
  });
});
