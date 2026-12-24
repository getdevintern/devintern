import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { PlanStore } from "../src/lib/state/plans";
import { runWorkerReadCommand } from "../src/lib/worker/dashboard-read-cli";
import {
  reportUnknownPlanAction,
  routePlansArgs,
  runWorkerPlanAction,
} from "../src/lib/worker/plans-command";
import type { PlanActionName } from "../src/lib/worker/plans-command";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

setDefaultTimeout(30_000);

const WORKSPACE_TOML = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[mcp]
allow_direct_delegation = false

[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;

const PLAN = {
  title: "Retries",
  goal: "Retry checkout",
  contract: "Use RetryPolicy.",
  tasks: [{ localId: "a", title: "First", brief: "Add retries.\n\n## Acceptance\n- tested\n" }],
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "worker-plans-command-"));
  writeFileSync(workspaceConfigPath(dir), WORKSPACE_TOML);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function run(action: PlanActionName, args: string[], stdin = "") {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runWorkerPlanAction(action, [...args, "--workspace", dir], {
    log: (message) => stdout.push(message),
    error: (message) => stderr.push(message),
    readStdin: () => stdin,
    waitPollIntervalMs: 10,
  });
  return { exitCode, stdout, stderr: stderr.join("\n") };
}

/** Run with `--json`: exactly one object on stdout. */
async function json(action: PlanActionName, args: string[], stdin?: string) {
  const result = await run(action, [...args, "--json"], stdin);
  expect(result.stdout).toHaveLength(1);
  return { exitCode: result.exitCode, body: JSON.parse(result.stdout[0]!) };
}

/** Assert a coded failure and the ids of its next steps. */
async function expectFailure(
  action: PlanActionName,
  args: string[],
  errorCode: string,
  stepIds: string[],
  stdin?: string,
) {
  const { exitCode, body } = await json(action, args, stdin);
  expect(exitCode).toBe(1);
  expect(body.errorCode).toBe(errorCode);
  expect(body.message).toBeString();
  expect(body.error).toBe(body.message);
  expect(body.nextSteps.map((step: { id: string }) => step.id)).toEqual(stepIds);
  return body;
}

async function draft(): Promise<string> {
  const { body } = await json("propose", ["--file", "-"], JSON.stringify(PLAN));
  return body.planId;
}

async function activePlan(): Promise<string> {
  const planId = await draft();
  expect((await json("enqueue", [planId])).exitCode).toBe(0);
  return planId;
}

function store<T>(body: (plans: PlanStore) => T): T {
  const plans = new PlanStore(workspaceDbPath(dir));
  try {
    return body(plans);
  } finally {
    plans.close();
  }
}

function ask(planId: string): number {
  return store(
    (plans) =>
      plans
        .supervision()
        .addQuestion({ planId, question: "Which backoff?", options: ["linear"], askedBy: "rules" })
        .question.id,
  );
}

const eventActor = (planId: string, kind: string) =>
  store((plans) => plans.events(planId).find((event) => event.kind === kind)?.actor);

describe("devintern worker plans actions", () => {
  test("propose stores a draft from a file or stdin", async () => {
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(PLAN));
    const { exitCode, body } = await json("propose", ["--file", file]);
    expect(exitCode).toBe(0);
    expect(body).toMatchObject({ ok: true, status: "draft" });
    expect(body.planId).toStartWith("plan_");

    const human = await run("propose", ["--file", "-"], JSON.stringify(PLAN));
    expect(human.stdout.join("\n")).toContain("devintern worker plans enqueue plan_");
  });

  test("propose rejects input the tool would reject", async () => {
    const body = await expectFailure(
      "propose",
      ["--file", "-"],
      "invalid_arguments",
      ["help"],
      JSON.stringify({ ...PLAN, tasks: [] }),
    );
    expect(body.message).toContain("tasks:");
    await expectFailure("propose", ["--file", "-"], "invalid_arguments", ["help"], "not json");
    await expectFailure("propose", [], "invalid_arguments", ["help"]);
  });

  test("enqueue is not gated by [mcp] allow_direct_delegation", async () => {
    const planId = await draft();
    const { exitCode, body } = await json("enqueue", [planId]);
    expect(exitCode).toBe(0);
    expect(body).toMatchObject({ planId, status: "active", alreadyEnqueued: false });
    expect(body.tasks).toHaveLength(1);
    expect(eventActor(planId, "enqueued")).toBe("cli");
  });

  test("enqueue of an unknown plan points at the plan list", async () => {
    await expectFailure("enqueue", ["plan_missing"], "not_found", ["list-plans"]);
  });

  test("pause and resume flip the supervisor", async () => {
    const planId = await activePlan();
    expect((await json("pause", [planId])).body).toEqual({ planId, paused: true, changed: true });
    expect((await json("resume", [planId])).body).toEqual({ planId, paused: false, changed: true });
  });

  test("pause and resume refuse a draft and point at it and at enqueue", async () => {
    const planId = await draft();
    const steps = ["show-plan", "enqueue", "help"];
    const body = await expectFailure("pause", [planId], "invalid_arguments", steps);
    expect(body.nextSteps[1].command).toStartWith(
      `devintern worker plans enqueue ${planId} --json`,
    );
    await expectFailure("resume", [planId], "invalid_arguments", steps);
    await expectFailure("instruct", [planId, "--message", "retry a"], "conflict", [
      "show-plan",
      "enqueue",
    ]);
  });

  test("a settled plan refusal points at the plan, not at enqueue", async () => {
    const planId = await activePlan();
    store((plans) => plans.transition(planId, ["active"], "completed"));
    for (const action of ["pause", "cancel"] as const) {
      await expectFailure(action, [planId], "invalid_arguments", ["show-plan", "help"]);
    }
  });

  test("cancel withdraws pending tasks and records the reason", async () => {
    const planId = await activePlan();
    const { body } = await json("cancel", [planId, "--reason", "superseded"]);
    expect(body).toMatchObject({ planId, status: "cancelled", running: [] });
    expect(body.cancelled).toHaveLength(1);
  });

  test("cancel of an unknown plan fails", async () => {
    await expectFailure("cancel", ["plan_missing"], "not_found", ["list-plans"]);
  });

  test("wait returns on timeout and on a new question", async () => {
    const planId = await activePlan();
    const timedOut = await json("wait", [planId, "--timeout", "1"]);
    expect(timedOut.exitCode).toBe(0);
    expect(timedOut.body).toMatchObject({ reason: "timeout", timedOut: true, timeoutSeconds: 1 });

    const id = ask(planId);
    const asked = await json("wait", [planId]);
    expect(asked.body).toMatchObject({ reason: "question", timeoutSeconds: 600 });
    expect(asked.body.questions).toMatchObject([{ id }]);

    const skipped = await json("wait", [
      planId,
      "--timeout",
      "1",
      "--after-question-id",
      String(id),
    ]);
    expect(skipped.body.reason).toBe("timeout");
  });

  test("wait caps the timeout and rejects a bad one or a draft", async () => {
    const planId = await draft();
    const refused = await expectFailure("wait", [planId], "invalid_arguments", [
      "show-plan",
      "enqueue",
      "help",
    ]);
    expect(refused.message).toContain(`enqueue_plan, or devintern worker plans enqueue ${planId}`);
    const bad = await expectFailure("wait", [planId, "--timeout", "0"], "invalid_arguments", [
      "help",
    ]);
    expect(bad.message).toContain("--timeout");

    await json("enqueue", [planId]);
    ask(planId);
    expect((await json("wait", [planId, "--timeout", "5000"])).body.timeoutSeconds).toBe(600);
  });

  test("questions lists open ones", async () => {
    const planId = await activePlan();
    const id = ask(planId);
    const { body } = await json("questions", [planId]);
    expect(body).toMatchObject({ planId, questions: [{ id, status: "open" }] });
    const human = await run("questions", [planId]);
    expect(human.stdout.join("\n")).toContain("Which backoff?");
  });

  test("questions shows a recommendation next to the plain options", async () => {
    const planId = await activePlan();
    ask(planId);
    const recommendation = { option: "jitter", reason: "It spreads the load." };
    store((plans) =>
      plans.supervision().addQuestion({
        planId,
        question: "Which retry?",
        options: ["fixed", "jitter"],
        askedBy: "supervisor",
        recommendation,
      }),
    );
    const { body } = await json("questions", [planId]);
    const [plain, recommended] = body.questions as object[];
    expect(plain).not.toHaveProperty("recommendation");
    expect(recommended).toMatchObject({ options: ["fixed", "jitter"], recommendation });
    const human = (await run("questions", [planId])).stdout.join("\n");
    expect(human).toContain(
      "      - fixed\n      - jitter\n      Recommended: jitter\n      Why: It spreads the load.",
    );
    expect(human.match(/Recommended:/g)).toHaveLength(1);
  });

  test("questions of an unknown plan fails", async () => {
    await expectFailure("questions", ["plan_missing"], "not_found", ["list-plans"]);
  });

  test("answer closes a question once", async () => {
    const planId = await activePlan();
    const id = ask(planId);
    const args = [planId, String(id), "--answer", "linear"];
    expect((await json("answer", args)).body).toEqual({
      planId,
      questionId: id,
      status: "answered",
      answeredBy: "cli",
    });
    await expectFailure("answer", args, "conflict", ["show-plan"]);
  });

  test("an unknown question on an existing plan points at its questions", async () => {
    const planId = await activePlan();
    const body = await expectFailure("answer", [planId, "999", "--answer", "linear"], "not_found", [
      "list-plan-questions",
    ]);
    expect(body.nextSteps[0].command).toStartWith(
      `devintern worker plans questions ${planId} --status all --json`,
    );
    await expectFailure("answer", ["plan_missing", "999", "--answer", "x"], "not_found", [
      "list-plans",
    ]);
  });

  test("instruct records the message for an active plan", async () => {
    const planId = await activePlan();
    const { body } = await json("instruct", [planId, "--message", "retry a"]);
    expect(body).toMatchObject({ planId, status: "recorded", actor: "cli" });
  });

  test("instruct refuses a paused plan", async () => {
    const planId = await activePlan();
    await json("pause", [planId]);
    await expectFailure("instruct", [planId, "--message", "retry a"], "conflict", ["show-plan"]);
  });

  test("a missing workspace is no_workspace", async () => {
    rmSync(workspaceConfigPath(dir));
    await expectFailure("enqueue", ["plan_missing"], "no_workspace", ["scaffold"]);
  });

  test("an explicit --workspace file that is not a workspace.toml touches nothing", async () => {
    const other = mkdtempSync(join(tmpdir(), "worker-plans-other-"));
    try {
      const file = join(other, "other.toml");
      writeFileSync(file, WORKSPACE_TOML);
      // Also with a real workspace.toml next to it, which must not stand in.
      for (const sibling of [false, true]) {
        if (sibling) writeFileSync(workspaceConfigPath(other), WORKSPACE_TOML);
        const stdout: string[] = [];
        const exitCode = await runWorkerPlanAction(
          "propose",
          ["--file", "-", "--json", "--workspace", file],
          {
            log: (message) => stdout.push(message),
            error: () => {},
            readStdin: () => JSON.stringify(PLAN),
          },
        );
        expect(exitCode).toBe(1);
        expect(JSON.parse(stdout[0]!)).toMatchObject({
          errorCode: "no_workspace",
          message: `${file} is not a workspace.toml.`,
        });
        expect(existsSync(workspaceDbPath(other))).toBe(false);
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("a --workspace path that cannot be inspected is no_workspace", async () => {
    const path = join(workspaceConfigPath(dir), "sub");
    const stdout: string[] = [];
    const exitCode = await runWorkerPlanAction(
      "enqueue",
      ["plan_missing", "--json", "--workspace", path],
      { log: (message) => stdout.push(message), error: () => {} },
    );
    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      errorCode: "no_workspace",
      message: `No workspace.toml at ${join(path, "workspace.toml")}.`,
    });
  });

  test("the subcommand is found after leading flags", () => {
    expect(routePlansArgs(["--json", "enqueue", "plan_1"])).toEqual({
      kind: "action",
      name: "enqueue",
      args: ["--json", "plan_1"],
    });
    expect(routePlansArgs(["--workspace", "show", "--json", "enqueue", "plan_1"])).toEqual({
      kind: "action",
      name: "enqueue",
      args: ["--workspace", "show", "--json", "plan_1"],
    });
    expect(routePlansArgs([`--workspace=${dir}`, "--status", "all", "questions", "p"])).toEqual({
      kind: "action",
      name: "questions",
      args: [`--workspace=${dir}`, "--status", "all", "p"],
    });
    expect(routePlansArgs(["--json", "show", "plan_1"])).toEqual({
      kind: "read",
      args: ["show", "--json", "plan_1"],
    });
    for (const args of [[], ["--json"], ["--status", "draft", "--workspace", dir], ["-h"]]) {
      expect(routePlansArgs(args)).toEqual({ kind: "read", args });
    }
  });

  test("a mistyped subcommand is a coded failure naming the valid ones", () => {
    const route = routePlansArgs(["enque", "plan_1", "--json"]);
    if (route.kind !== "unknown") throw new Error(route.kind);
    const stdout: string[] = [];
    const exitCode = reportUnknownPlanAction(route.name, route.args, {
      log: (message) => stdout.push(message),
      error: () => {},
    });
    expect(exitCode).toBe(1);
    expect(stdout).toHaveLength(1);
    const body = JSON.parse(stdout[0]!);
    expect(body.errorCode).toBe("invalid_arguments");
    expect(body.message).toContain('"enque"');
    expect(body.message).toContain("show, propose, enqueue, pause, resume, cancel, wait");
    expect(body.nextSteps).toMatchObject([{ command: "devintern worker plans --help" }]);
  });

  test("without --json a failure goes to stderr only", async () => {
    const result = await run("enqueue", ["plan_missing"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toContain("plan plan_missing not found");
  });

  test("plans --help and each subcommand's --help list the options", async () => {
    let help = "";
    runWorkerReadCommand("plans", ["--help"], {
      stdout: (text) => (help += text),
      stderr: () => {},
    });
    for (const name of ["propose", "enqueue", "pause", "resume", "cancel", "wait"]) {
      expect(help).toContain(`plans ${name} `);
    }
    for (const name of ["questions", "answer", "dismiss", "instruct"]) {
      expect(help).toContain(`plans ${name} <planId>`);
    }
    const wait = await run("wait", ["--help"]);
    expect(wait.stdout.join("\n")).toContain("--after-question-id");
  });
});
