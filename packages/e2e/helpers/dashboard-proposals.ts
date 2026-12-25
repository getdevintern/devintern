/**
 * Proposals stored by `devintern mcp` and decided through the dashboard API of
 * a running worker: one {@link WorkerFixture} with its embedded dashboard and
 * one MCP client on the same workspace.
 *
 * Every MCP message, HTTP response and CLI output is recorded, so a test can
 * assert that a workspace secret reached none of them.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dashboardBaseUrl, dashboardWriteHeaders, waitForDashboardHealth } from "./dashboard";
import { McpStdioClient, toolJson } from "./mcp-client";
import { freePort } from "./webhook-server";
import { WorkerFixture } from "./worker";
import type { WorkerFixtureOptions } from "./worker";
import { singleJson } from "./worker-cli-state";

/** The workspace's one automation; it only runs when a test starts it. */
export const PROPOSED_AUTOMATION_ID = "e2e-proposed-run";

/** What `worker proposals show --json` prints (the fields tests assert on). */
export interface ProposalView {
  id: string;
  kind: string;
  status: string;
  lastError?: string;
  outcome: Record<string, unknown>;
  details: Record<string, unknown>;
  result?: { summary: string; detail?: Record<string, unknown> };
}

/** Status and parsed body of an apply or discard call. */
export interface ProposalResponse {
  status: number;
  body: {
    status?: string;
    message?: string;
    error?: string;
    detail?: Record<string, unknown>;
  };
}

/** The part of `GET /api/workspace` that reports the running worker's config. */
export interface ConfigSyncView {
  configSync?: string;
  appliedConfig?: { appliedAt: number };
  config?: { workspace: { execution: { maxConcurrency: number } } };
}

export class ProposalWorker {
  private readonly http: string[] = [];
  private readonly cli: string[] = [];
  private client: McpStdioClient | undefined;

  private constructor(
    readonly worker: WorkerFixture,
    readonly baseUrl: string,
  ) {}

  static async create(options: WorkerFixtureOptions = {}): Promise<ProposalWorker> {
    const port = await freePort();
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-proposals-",
      // A worker with no configured work refuses to start; this one is never due.
      automations: [
        {
          id: PROPOSED_AUTOMATION_ID,
          cron: "0 0 1 1 *",
          prompt: "Change the greeting to Hello, world! and run bun test.",
          openPr: false,
        },
      ],
      ...options,
      dashboard: { port },
    });
    return new ProposalWorker(worker, dashboardBaseUrl("127.0.0.1", port));
  }

  /** Prepare the workspace, start the daemon, and connect the MCP client. */
  async start(): Promise<void> {
    await this.worker.prepare();
    this.worker.start();
    await this.worker.waitForReady();
    await waitForDashboardHealth(this.baseUrl, {
      assertAlive: () => {
        if (!this.worker.running) throw new Error(`worker exited\n${this.worker.tail()}`);
      },
      describe: () => this.worker.tail(),
    });
    this.client = new McpStdioClient(this.worker.workspaceDir, this.worker.env);
    await this.client.initialize();
  }

  /** Close the MCP client and dispose the worker; both are always attempted. */
  async dispose(): Promise<void> {
    const results = await Promise.allSettled([this.client?.close(), this.worker.dispose()]);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [String(result.reason)] : [],
    );
    if (failures.length > 0) {
      throw new Error(`Could not clean up ${this.worker.root}:\n${failures.join("\n")}`);
    }
  }

  /** Call one MCP tool and return its JSON document. */
  async tool<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}) {
    if (!this.client) throw new Error("ProposalWorker is not started");
    return toolJson<T>(await this.client.callTool(name, args));
  }

  /** Store a proposal with one of the `propose_*` tools and return its id. */
  async propose(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.tool<{ ok: boolean; proposalId?: string; errors?: string[] }>(
      name,
      args,
    );
    if (!result.ok || !result.proposalId) {
      throw new Error(`${name} was refused: ${result.errors?.join("; ")}`);
    }
    return result.proposalId;
  }

  /** Propose replacing `from` with `to` in the workspace config as MCP serves it. */
  async proposeConfigEdit(from: string, to: string): Promise<string> {
    const config = await this.tool<{ text: string; baseHash: string }>("get_workspace_config");
    if (!config.text.includes(from)) throw new Error(`workspace.toml has no ${from}`);
    return this.propose("propose_workspace_change", {
      toml: config.text.replace(from, to),
      baseHash: config.baseHash,
      rationale: "e2e",
    });
  }

  /** `POST /api/assistant/proposals/:id/apply|discard`, as the dashboard sends it. */
  async decide(
    id: string,
    action: "apply" | "discard",
    body?: Record<string, unknown>,
  ): Promise<ProposalResponse> {
    const response = await fetch(`${this.baseUrl}/api/assistant/proposals/${id}/${action}`, {
      method: "POST",
      headers: dashboardWriteHeaders(this.baseUrl),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    this.http.push(text);
    return { status: response.status, body: JSON.parse(text) as ProposalResponse["body"] };
  }

  /** `devintern worker proposals show <id> --json`. */
  async show(id: string): Promise<ProposalView> {
    const result = await this.worker.runCli(["worker", "proposals", "show", id, "--json"]);
    this.cli.push(result.stdout, result.stderr);
    if (result.exitCode !== 0) {
      throw new Error(`proposals show exited ${result.exitCode}:\n${result.stderr}`);
    }
    return singleJson<ProposalView>(result);
  }

  /** Poll `GET /api/workspace` until the worker confirms a config applied after `after`. */
  async waitForAppliedConfig(after = 0, timeoutMs = 20_000): Promise<ConfigSyncView> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const text = await (await fetch(`${this.baseUrl}/api/workspace`)).text();
      this.http.push(text);
      const view = JSON.parse(text) as ConfigSyncView;
      if (view.configSync === "applied" && (view.appliedConfig?.appliedAt ?? 0) > after) {
        return view;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for an applied config; last configSync=${view.configSync}\n` +
            this.worker.tail(),
        );
      }
      await Bun.sleep(100);
    }
  }

  get workspaceToml(): string {
    return readFileSync(join(this.worker.workspaceDir, "workspace.toml"), "utf8");
  }

  set workspaceToml(text: string) {
    writeFileSync(join(this.worker.workspaceDir, "workspace.toml"), text);
  }

  /** Everything a client of the MCP server, the dashboard API or the CLI was sent. */
  get clientOutput(): string {
    const mcp = this.client ? [...this.client.stdoutLines, this.client.stderr] : [];
    return [...mcp, ...this.http, ...this.cli].join("\n");
  }
}
