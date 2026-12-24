/**
 * Run suggestions: a worker with an embedded dashboard whose one automation run
 * reports a suggestions block, plus the dashboard and CLI calls that read and act
 * on the stored items.
 */

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dashboardBaseUrl, dashboardWriteHeaders, waitForDashboardHealth } from "./dashboard";
import { freePort } from "./webhook-server";
import { WorkerFixture } from "./worker";

export const SUGGESTIONS_START = "<!-- devintern:suggestions:start -->";
export const SUGGESTIONS_END = "<!-- devintern:suggestions:end -->";
/** Last line of the long report, far past the point where the stored excerpt is cut. */
export const REPORT_TAIL_SENTINEL = "E2EREPORTTAIL";
const AUTOMATION_ID = "e2e-suggestions";

/** The items as the agent writes them; index 1 is invalid (unknown kind). */
export const REPORTED_ITEMS = [
  { kind: "task", title: "Greet the second repo", body: "Change its greeting.", repo: "second" },
  { kind: "wish", title: "Invalid item", body: "Its kind does not exist." },
  { kind: "config", title: "Tighten the schedule", body: "Runs overlap." },
  { kind: "note", title: "Tests are thin", body: "Only a prefix is asserted." },
  { kind: "task", title: "Assert the greeting", body: "Assert the exact value.", repo: "nowhere" },
];

export interface Suggestion {
  runId: number;
  id: string;
  kind: string;
  title: string;
  body: string;
  repo?: string;
  status: string;
  taskKey?: string;
  actedBy?: string;
  actedAt?: number;
}

/** `GET /api/suggestions`. */
export interface OpenSuggestions {
  suggestions: Array<Suggestion & { automationId?: string; startedAt: number }>;
  total: number;
}

export interface SuggestionRunDetail {
  stages: Array<{ detail?: string }>;
  suggestions: Suggestion[];
  lineage: {
    parent: { runId: number; relation: string } | null;
    spawned: Array<{ kind: string; taskKey?: string }>;
  };
}

/** A long final report (summary block over 10,000 characters), then the suggestions block. */
function reportWithSuggestions(): string {
  const filler = Array.from(
    { length: 200 },
    (_, index) => `- Checked fixture item ${index} and left it as it was found.`,
  );
  return [
    "<!-- devintern:summary:start -->",
    "## What changed",
    ...filler,
    REPORT_TAIL_SENTINEL,
    "<!-- devintern:summary:end -->",
    "",
    SUGGESTIONS_START,
    JSON.stringify(REPORTED_ITEMS),
    SUGGESTIONS_END,
  ].join("\n");
}

/**
 * Worker whose embedded dashboard and manual-only automation report suggestions.
 * Call {@link SuggestionWorker.start}, and `worker.dispose()` in `finally`.
 */
export class SuggestionWorker {
  private constructor(
    readonly worker: WorkerFixture,
    readonly baseUrl: string,
    /** Printed by the agent after its normal output for as long as it exists. */
    private readonly reportFile: string,
  ) {}

  static async create(): Promise<SuggestionWorker> {
    const port = await freePort();
    const worker = new WorkerFixture({
      repos: ["fixture", "second"],
      automations: [
        {
          id: AUTOMATION_ID,
          // Never due during a test: the only run is the manual one.
          cron: "0 0 1 1 *",
          prompt: "Change the greeting to Hello, world! and run bun test.",
          repo: "fixture",
          openPr: false,
        },
      ],
      dashboard: { port },
    });
    const reportFile = join(worker.root, "report-append.md");
    writeFileSync(reportFile, reportWithSuggestions());
    worker.env.E2E_AGENT_REPORT_APPEND_FILE = reportFile;
    worker.env.E2E_AGENT_PROMPT_FILE = join(worker.root, "agent-prompts.txt");
    return new SuggestionWorker(worker, dashboardBaseUrl("127.0.0.1", port), reportFile);
  }

  /** Start (or restart) the daemon and wait for it and its dashboard. */
  async start(): Promise<void> {
    this.worker.start();
    await this.worker.waitForReady();
    await waitForDashboardHealth(this.baseUrl, {
      assertAlive: () => {
        if (!this.worker.running) throw new Error(`worker exited\n${this.worker.tail()}`);
      },
      describe: () => this.worker.tail(),
    });
  }

  /** Stop reporting the block, so later agent runs print only their normal output. */
  stopReporting(): void {
    rmSync(this.reportFile);
  }

  /** Trigger the automation through **Run now** and return its settled run. */
  async runAutomation() {
    const response = await this.post(`/api/automations/${AUTOMATION_ID}/run`);
    if (response.status !== 202) {
      throw new Error(`run now: ${response.status} ${JSON.stringify(response.body)}`);
    }
    return await this.worker.waitForAutomationRun(AUTOMATION_ID);
  }

  async get<T>(path: string): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`);
    if (!response.ok) throw new Error(`GET ${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  }

  async post(path: string, body?: unknown) {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: dashboardWriteHeaders(this.baseUrl),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      body: (await response.json()) as {
        error?: string;
        taskKey?: string;
        suggestion?: Suggestion;
      },
    };
  }

  async suggestions(runId: number): Promise<Suggestion[]> {
    const path = `/api/runs/${runId}/suggestions`;
    return (await this.get<{ suggestions: Suggestion[] }>(path)).suggestions;
  }

  /** `devintern worker runs suggestions <id>`, as text or parsed `--json`. */
  async cli(runId: number, json: true): Promise<Suggestion[]>;
  async cli(runId: number, json: false): Promise<string>;
  async cli(runId: number, json: boolean): Promise<Suggestion[] | string> {
    const args = ["worker", "runs", "suggestions", String(runId), ...(json ? ["--json"] : [])];
    const result = await this.worker.runCli(args);
    if (result.exitCode !== 0) {
      throw new Error(`runs suggestions exited ${result.exitCode}:\n${result.stderr}`);
    }
    return json
      ? (JSON.parse(result.stdout) as { suggestions: Suggestion[] }).suggestions
      : result.stdout;
  }

  /** Delegate one suggestion the way the **New task** form does. */
  delegate(item: Suggestion, idempotencyKey: string, suggestionId: string = item.id) {
    return this.post("/api/tasks", {
      repo: item.repo,
      title: item.title,
      body: item.body,
      parentRunId: item.runId,
      suggestionId,
      idempotencyKey,
    });
  }

  act(item: Suggestion, action: "dismiss" | "reopen") {
    return this.post(`/api/runs/${item.runId}/suggestions/${item.id}/${action}`);
  }
}
