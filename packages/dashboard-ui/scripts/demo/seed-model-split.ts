/**
 * Model-split part of the demo seed (see `seed.ts`): finished tasks that the
 * `sonnet-trial` rule divided between two models, so the Stats view compares
 * them. They are older than every other demo run, which keeps the first page of
 * Runs as it is.
 */

import type { Database } from "bun:sqlite";

import { decideModel } from "../../../code/src/lib/agent/model-routing";
import type { AgentUsageStep, RunAgentUsage } from "../../../code/src/lib/state/run-agent-usage";
import type { RunStore } from "../../../code/src/lib/state/run-recorder";

const MIN = 60_000;
const REPO = "acme/api";
const HARNESS = "claude-code";
const WEIGHTS = { opus: 50, sonnet: 50 };
const RULE = {
  id: "sonnet-trial",
  harness: HARNESS,
  split: true,
  models: Object.entries(WEIGHTS).map(([model, weight]) => ({ model, weight })),
};

/** The rule, for the demo's `workspace.toml`. */
export const MODEL_SPLIT_TOML = `
[[model_routing.rules]]
id = "${RULE.id}"
size = ["small", "medium"]
split = { ${Object.entries(WEIGHTS)
  .map(([model, weight]) => `${model} = ${weight}`)
  .join(", ")} }
`;

const CHANGES = [
  "Validate input of",
  "Add pagination to",
  "Cover the error paths of",
  "Log slow queries in",
  "Return typed errors from",
  "Cache lookups in",
  "Remove the deprecated fields of",
  "Add rate limits to",
];
const AREAS = [
  "the invoices endpoint",
  "the webhook deliveries API",
  "the team members endpoint",
  "the audit log export",
  "the projects search",
  "the usage reports",
  "the API key settings",
  "the notification preferences",
  "the billing portal",
];
const TASKS = CHANGES.length * AREAS.length;
/** Minutes between tasks: all of them fit in the default 30-day window. */
const SPACING = 490;
const NEWEST = 4_500;

const tokens = (input: number, output: number, cached: number, written: number) => ({
  inputTokens: input,
  outputTokens: output,
  cachedInputTokens: cached,
  cacheWriteTokens: written,
});

interface SeedInput {
  db: Database;
  store: RunStore;
  ago: (minutes: number) => number;
}

/** One closed or open PR of a task, and sometimes a follow-up run on it. */
function seedPr(input: SeedInput, index: number, runId: number, finishedAt: number): void {
  const { db, store } = input;
  const number = 4100 + index;
  const url = `https://github.com/${REPO}/pull/${number}`;
  const outcome = index % 13 === 5 ? "closed" : index % 17 === 3 ? "open" : "merged";
  const mergedAt = outcome === "merged" ? finishedAt + (40 + ((index * 37) % 400)) * MIN : null;
  db.run("UPDATE runs SET pr_number = ?, pr_url = ? WHERE id = ?", [number, url, runId]);
  db.run(
    `INSERT INTO agent_prs (provider, instance_url, project_path, change_number, web_url, repo,
       pr_number, task_key, state, close_reason, merged_at, host_merged_at, created_at, updated_at,
       changed_lines)
     VALUES ('github', 'https://github.com', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      REPO,
      number,
      url,
      REPO,
      number,
      taskKey(index),
      outcome === "open" ? "open" : "closed",
      outcome === "open" ? null : outcome,
      mergedAt,
      mergedAt,
      finishedAt,
      mergedAt ?? finishedAt,
      40 + ((index * 83) % 780),
    ],
  );
  const origin = index % 7 === 2 ? "ci_fix" : index % 5 === 1 ? "pr_mention" : undefined;
  if (!origin) return;
  const id = store.createRun({
    origin,
    harness: HARNESS,
    repo: REPO,
    prNumber: number,
    prUrl: url,
  });
  const startedAt = finishedAt + 10 * MIN;
  db.run("UPDATE runs SET started_at = ?, finished_at = ?, status = 'succeeded' WHERE id = ?", [
    startedAt,
    startedAt + 9 * MIN,
    id,
  ]);
  call(input, id, origin === "ci_fix" ? "ci-fix" : "review-feedback", "sonnet", {
    startedAt,
    minutes: 8,
    usage: tokens(900, 9_000, 1_500_000, 90_000),
  });
}

function call(
  { store }: SeedInput,
  runId: number,
  step: AgentUsageStep,
  model: string,
  work: { startedAt: number; minutes: number; usage: RunAgentUsage["usage"]; harness?: string },
): void {
  const { startedAt, minutes, usage, harness = HARNESS } = work;
  const id = store.agentUsage.start({ runId, step, harness, model }, startedAt);
  if (id === undefined) throw new Error(`demo seed: no run #${runId}`);
  store.agentUsage.finish(id, { durationMs: minutes * MIN, usage });
}

function taskKey(index: number): string {
  return `PROJ-${1500 + index}`;
}

function seedTask(input: SeedInput, index: number): void {
  const { db, store } = input;
  const key = taskKey(index);
  const decision = decideModel(RULE, key);
  const startedAt = input.ago(NEWEST + (TASKS - 1 - index) * SPACING);
  const failed = index % 9 === 4;
  // A failover: another agent implemented the task the split gave to this model.
  const switched = index % 19 === 6;
  const rounds = index % 4 === 1 ? 2 : 1;
  const minutes = (decision.model === "opus" ? 13 : 10) + (index % 8);
  const finishedAt = startedAt + (minutes + 4 + rounds * 4) * MIN;
  const id = store.createRun({
    origin: "task",
    taskKey: key,
    tracker: "jira",
    team: "engineering",
    harness: switched ? "codex" : HARNESS,
    repo: REPO,
    ticketUrl: `https://acme.atlassian.net/browse/${key}`,
    attempt: 1,
  });
  store.modelRouting.set(id, decision);
  const title = `${CHANGES[index % CHANGES.length]} ${AREAS[index % AREAS.length]}`;
  const reason = failed
    ? "Verification failed after 2 repair attempts: the integration tests still fail"
    : `Opened pull request #${4100 + index}`;
  db.run(
    `UPDATE runs SET started_at = ?, finished_at = ?, status = ?, outcome_reason = ?,
       task_description = ?, step_active = 0 WHERE id = ?`,
    [
      startedAt,
      finishedAt,
      failed ? "failed" : "succeeded",
      reason,
      `# ${title}\n\nSee the ticket for context and acceptance criteria.`,
      id,
    ],
  );
  const stage = (name: string, status: string, start: number, end: number, detail?: unknown) =>
    db.run(
      `INSERT INTO run_stages (run_id, stage, status, summary, detail, started_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        name,
        status,
        name === "outcome" ? reason : null,
        detail ? JSON.stringify(detail) : null,
        start,
        end,
      ],
    );
  const implementAt = startedAt + 2 * MIN;
  const implementedAt = implementAt + minutes * MIN;
  stage("implementation", "succeeded", implementAt, implementedAt, { harness: HARNESS });
  call(input, id, "implement", switched ? "gpt-5.5-codex" : decision.model, {
    startedAt: implementAt,
    minutes,
    ...(switched ? { harness: "codex" } : {}),
    // Some calls ended without a token report.
    usage:
      index % 11 === 7
        ? undefined
        : switched
          ? tokens(700_000, 12_000, 610_000, 52_000)
          : tokens(minutes * 90, minutes * 1_400, minutes * 210_000, minutes * 14_000),
  });
  for (let round = 0; round < rounds; round += 1) {
    const verifyAt = implementedAt + round * 4 * MIN;
    const approved = !failed && round === rounds - 1;
    // Ends before the next pass starts, so that each agent call belongs to one pass.
    const verifiedAt = verifyAt + 4 * MIN - 1_000;
    stage("verify", approved ? "succeeded" : "failed", verifyAt, verifiedAt, { approved });
    call(input, id, "verify", "sonnet", {
      startedAt: verifyAt,
      minutes: 3,
      usage: tokens(300, 3_800, 520_000, 41_000),
    });
  }
  stage("outcome", failed ? "failed" : "succeeded", finishedAt, finishedAt);
  if (!failed) seedPr(input, index, id, finishedAt);
}

/** Record the split's tasks, with their agent calls, PRs, and follow-up runs. */
export function seedModelSplit(input: SeedInput): void {
  for (let index = 0; index < TASKS; index += 1) seedTask(input, index);
}
