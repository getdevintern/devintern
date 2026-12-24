/**
 * `devintern worker plans [show <id>]`: the dashboard's orchestrator plan GET
 * routes without HTTP, and their human output. Part of the read-only commands
 * of `dashboard-read-cli.ts`, with the same contract: `--json` prints the
 * route body, and nothing is written.
 */

import type { ApiResponse } from "../observability/dashboard-api";
import { DashboardPlans } from "../observability/dashboard-plans";
import type { PlanSummary, PlanTaskView, PlanView } from "../plans/plan-view";
import { recommendationLines } from "../plans/question-recommendation";
import type { PlanEvent } from "../state/plans";
import type { CommandSpec } from "./dashboard-read-cli";
import { formatTime, table } from "./dashboard-read-format";

/** Longest contract excerpt and newest events shown without `--json`. */
const CONTRACT_LINES = 8;
const LINE_CHARS = 160;
const TIMELINE_EVENTS = 8;

function clip(text: string): string {
  return text.length > LINE_CHARS ? `${text.slice(0, LINE_CHARS - 1)}…` : text;
}

function progress(plan: Pick<PlanView, "progress">): string {
  return `${plan.progress.done}/${plan.progress.total} done`;
}

function renderPlans(body: { plans: PlanSummary[] }): string {
  if (body.plans.length === 0) return "No plans.";
  const rows = body.plans.map((plan) => [
    plan.id,
    plan.paused ? `${plan.status} (paused)` : plan.status,
    progress(plan),
    plan.openQuestions > 0 ? `${plan.openQuestions} open` : "-",
    plan.title,
  ]);
  return table(["ID", "STATUS", "PROGRESS", "QUESTIONS", "TITLE"], rows);
}

function taskLines(task: PlanTaskView): string[] {
  const lines = [`  ${task.localId}  [${task.status}] ${task.title}  (${task.repo})`];
  const { result } = task;
  const facts: [string, string | undefined][] = [
    ["Task", task.taskKey],
    ["After", task.dependsOn.join(", ")],
    ["Waiting", task.blockedBy ? undefined : task.waitingReason],
    ["Blocked by", task.blockedBy?.join(", ")],
    ["Run", result?.runId === undefined ? undefined : String(result.runId)],
    ["PR", result?.prUrl && `${result.prUrl}${result.prState ? ` (${result.prState})` : ""}`],
    ["Error", result?.error && clip(result.error.split("\n")[0] ?? "")],
    ["Review", task.conformance?.verdict],
    [
      "Interfaces",
      task.interfaces
        ?.map((i) => `${i.verdict}${i.accepted ? " (accepted)" : ""} with ${i.with}`)
        .join(", "),
    ],
  ];
  for (const [label, value] of facts) {
    if (value) lines.push(`      ${label}: ${value}`);
  }
  return lines;
}

function openQuestionLines(plan: PlanView): string[] {
  const open = plan.questions.filter((question) => question.status === "open");
  if (open.length === 0) return [];
  const lines = ["", `Open questions (${open.length}):`];
  for (const question of open) {
    const about = question.localId ? ` [${question.localId}]` : "";
    lines.push(`  #${question.id}${about} ${question.question}`);
    for (const option of question.options) lines.push(`      - ${option}`);
    for (const line of recommendationLines(question.recommendation)) lines.push(`      ${line}`);
  }
  lines.push(
    "  Answer in the dashboard (Orchestrator), with the answer_plan_question MCP tool, or with:",
    `    devintern worker plans answer ${plan.id} <questionId> --answer <text>`,
    "  Or close one that no longer matters:",
    `    devintern worker plans dismiss ${plan.id} <questionId>`,
  );
  return lines;
}

function contractLines(contract: string): string[] {
  if (!contract.trim()) return [];
  const all = contract.trim().split("\n");
  const shown = all.slice(0, CONTRACT_LINES).map((line) => `  ${clip(line)}`);
  const hidden = all.length - shown.length;
  return [
    "",
    "Contract:",
    ...shown,
    ...(hidden > 0 ? [`  … ${hidden} more line(s) (--json)`] : []),
  ];
}

function timelineLines(events: PlanEvent[]): string[] {
  if (events.length === 0) return [];
  const recent = events.slice(-TIMELINE_EVENTS);
  const heading =
    events.length > recent.length
      ? `Timeline (last ${recent.length}; --json for more):`
      : "Timeline:";
  return [
    "",
    heading,
    ...recent.map((event) => `  ${formatTime(event.at)}  ${event.kind} by ${event.actor}`),
  ];
}

function renderPlan(plan: PlanView): string {
  const paused = plan.paused ? ` (paused${plan.pausedBy ? ` by ${plan.pausedBy}` : ""})` : "";
  return [
    `Plan ${plan.id}: ${plan.title}`,
    `  Status:     ${plan.status}${paused}`,
    `  Progress:   ${progress(plan)}`,
    `  Supervisor: ${plan.supervisor.state}`,
    `  Created:    ${formatTime(plan.createdAt)} by ${plan.createdBy}`,
    ...(plan.report ? [`  Report:     ${plan.report.outcome} (--json for the text)`] : []),
    "",
    "Goal:",
    ...plan.goal.split("\n").map((line) => `  ${line}`),
    ...openQuestionLines(plan),
    "",
    `Tasks (${plan.tasks.length}):`,
    ...plan.tasks.flatMap(taskLines),
    ...(plan.warnings.length > 0
      ? ["", "Warnings:", ...plan.warnings.map((warning) => `  - ${warning}`)]
      : []),
    ...contractLines(plan.contract),
    ...timelineLines(plan.events),
  ].join("\n");
}

/** `GET /api/plans/:id`, with a malformed id reported like an unknown one. */
function planResponse(workspaceDir: string, id: string): ApiResponse {
  const response = new DashboardPlans(workspaceDir).routeGet(
    `/api/plans/${id}`,
    new URLSearchParams(),
  );
  return response ?? { status: 404, body: { error: `plan ${id} not found` } };
}

export const PLANS_SPEC: CommandSpec = {
  usage: "plans [--status <status>]",
  route: "GET /api/plans",
  description: "List orchestrator plans, newest first, with progress and open questions.",
  options: { status: { type: "string" } },
  optionHelp: ["  --status <status>   draft | active | completed | cancelled"],
  positionals: { min: 0, max: 0 },
  flagParams: { status: "status" },
  run: (data, values) => {
    const params = new URLSearchParams();
    if (typeof values.status === "string") params.set("status", values.status);
    return {
      response: new DashboardPlans(data.workspaceDir).routeGet("/api/plans", params)!,
      render: renderPlans,
    };
  },
};

export const PLANS_SHOW_SPEC: CommandSpec = {
  usage: "plans show <planId>",
  route: "GET /api/plans/:id",
  description: "Show one plan: goal, tasks with status, run and PR, and open questions.",
  options: {},
  optionHelp: [],
  positionals: { min: 1, max: 1 },
  run: (data, _values, [id]) => ({
    response: planResponse(data.workspaceDir, id ?? ""),
    render: renderPlan,
  }),
};
