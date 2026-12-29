/**
 * An offline GitHub worker whose PR #7 gets a real merge conflict that the
 * deterministic agent may fail to resolve.
 *
 * On top of {@link GitHubOfflineWorker} it adds what the failure path needs: an
 * agent whose conflict turn can be switched while the worker runs
 * (`E2E_AGENT_CONFLICT_OUTCOME_FILE`), a daemon clock the test can move past a
 * retry backoff (`shifted-clock-preload.cjs`), a record of every push the bare
 * remote accepted, and a proxy that refuses all other HTTP(S).
 */

import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readQueueRows } from "./dashboard";
import { GitHubOfflineWorker } from "./github-offline-worker";
import { checkedCommand } from "./process";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { releaseAll } from "./tracker-forge-pr";
import type { WorkerRunRecord } from "./worker";
import { filesContaining } from "./worker-init-trackers";

const CLOCK_PRELOAD = join(import.meta.dir, "shifted-clock-preload.cjs");
const BASE_GREETING = 'export const greeting = "Hello, base!";\n';

/** What the agent does with a conflict; see `helpers/fake-agent.ts`. */
export type ConflictOutcome = "resolve" | "unresolved" | "staged-markers" | "fail";

/** One ref update the bare remote accepted. */
export interface AcceptedPush {
  before: string;
  after: string;
}

export class GitHubConflictFailure {
  readonly offline: GitHubOfflineWorker;
  /** The PR's head branch, once {@link openPr} returned. */
  branch = "";
  private proxy: RecordingProxy | undefined;

  constructor(env: Record<string, string> = {}) {
    this.offline = new GitHubOfflineWorker({
      workspaceToml: ["ci_failure_fix = false", 'conflict_resolution = "auto"'],
      deriveMergeability: true,
      daemonBunArgs: ["--preload", CLOCK_PRELOAD],
      env: { WORKER_BASE_SYNC_QUIET_SECONDS: "1", WORKER_RELAY_URL: "http://127.0.0.1:1", ...env },
    });
  }

  get worker() {
    return this.offline.worker;
  }

  get github() {
    return this.offline.github;
  }

  private get outcomePath(): string {
    return join(this.worker.root, "conflict-outcome");
  }

  private get clockPath(): string {
    return join(this.worker.root, "clock-offset");
  }

  private get pushLog(): string {
    return join(this.worker.remote, "e2e-accepted-pushes");
  }

  detail = (): string =>
    `${this.offline.detail()}\nconflict runs: ${JSON.stringify(this.runs())}\n` +
    `comments: ${JSON.stringify(this.github.comments)}`;

  /** Start the worker and let it open PR #7; the clock starts at real time. */
  async openPr(outcome: ConflictOutcome): Promise<void> {
    this.proxy = await startRecordingProxy();
    this.setAgent(outcome);
    this.moveClockTo(Date.now());
    await this.offline.setup();
    Object.assign(this.worker.env, proxyEnvironment(this.proxy.url), {
      E2E_AGENT_CONFLICT_OUTCOME_FILE: this.outcomePath,
      E2E_CLOCK_OFFSET_FILE: this.clockPath,
    });
    // `old new ref` of every accepted update, whoever pushed it.
    writeFileSync(
      join(this.worker.remote, "hooks/post-receive"),
      "#!/bin/sh\ncat >> e2e-accepted-pushes\n",
      { mode: 0o700 },
    );
    this.branch = (await this.offline.openAgentPr()).branch;
  }

  /** Advance the base with a commit that conflicts with the PR; returns the base tip. */
  async conflictBase(): Promise<string> {
    const sha = await this.offline.commitForBase(
      "src/greeting.ts",
      BASE_GREETING,
      "refs/e2e/conflicting-base",
    );
    this.offline.setBaseTip(sha);
    return sha;
  }

  /** A person pushes an unrelated commit to the PR branch; returns the new head. */
  async pushHumanCommit(): Promise<string> {
    const head = this.head();
    await checkedCommand(
      ["git", "fetch", "origin", this.branch],
      this.worker.seed,
      this.worker.env,
    );
    return this.offline.commitForBase(
      "src/human-note.ts",
      'export const note = "from a person";\n',
      `refs/heads/${this.branch}`,
      head,
    );
  }

  /** Choose what the next conflict turn does, also while the worker runs. */
  setAgent(outcome: ConflictOutcome): void {
    if (outcome === "resolve") rmSync(this.outcomePath, { force: true });
    else writeFileSync(this.outcomePath, outcome);
  }

  /** Make the daemon's wall clock read `target` (epoch ms) now; it runs on from there. */
  moveClockTo(target: number): void {
    writeFileSync(`${this.clockPath}.next`, String(target - Date.now()));
    renameSync(`${this.clockPath}.next`, this.clockPath);
  }

  /**
   * Wait for `count` whole poll ticks. The poller reads the PR, decides about
   * its base, and then reads the review list, so after the tick in progress
   * each further review read ends one full decision. With `at`, the daemon's
   * clock is held there, so a slow machine cannot let a backoff run out.
   */
  async polls(count: number, at?: number): Promise<void> {
    if (at !== undefined) this.moveClockTo(at);
    const reads = () => this.github.reviewListStatuses().length;
    const target = reads() + 1 + count;
    await this.worker.waitFor(
      `${count} more poll ticks`,
      () => {
        if (at !== undefined) this.moveClockTo(at);
        return reads() >= target ? true : undefined;
      },
      90_000,
    );
  }

  /** Conflict-resolution run records, oldest first. */
  runs(): WorkerRunRecord[] {
    return this.worker
      .runRecords()
      .filter((run) => run.origin === "conflict_resolution")
      .sort((a, b) => a.id - b.id);
  }

  /** Wait until conflict run number `count` has finished, and return it. */
  finishedRun(count: number): Promise<WorkerRunRecord> {
    return this.worker.waitFor(
      `conflict run ${count} to finish`,
      () => {
        const run = this.runs()[count - 1];
        return run?.finished_at ? run : undefined;
      },
      120_000,
    );
  }

  /** Conflict turns the agent started. */
  agentTurns(): number {
    return this.worker.agentInvocations().filter((i) => i.mode === "conflict").length;
  }

  /** The queue's base-sync events for the PR (none until a conflict is seen). */
  events(): Array<{ status: string; attempts: number }> {
    return readQueueRows(
      this.worker.dbPath,
      "base_sync_events",
      "SELECT status, attempts FROM base_sync_events ORDER BY rowid",
    );
  }

  head(): string {
    return this.offline.remoteSha(this.branch)!;
  }

  /** Every accepted push to the PR branch, in order. */
  pushes(): AcceptedPush[] {
    if (!existsSync(this.pushLog)) return [];
    return readFileSync(this.pushLog, "utf8")
      .split("\n")
      .map((line) => line.split(" "))
      .filter(([, , ref]) => ref === `refs/heads/${this.branch}`)
      .map(([before, after]) => ({ before: before!, after: after! }));
  }

  /** Accepted pushes that rewrote the branch instead of extending it. */
  forcedPushes(): AcceptedPush[] {
    return this.pushes().filter(
      ({ before, after }) =>
        !/^0+$/.test(before) && this.remoteGit("merge-base", "--is-ancestor", before, after) !== 0,
    );
  }

  /** `git push --force` style commands the worker ran. */
  forceCommands(): string[] {
    return this.offline
      .gitLines()
      .filter((line) => line.startsWith("push ") && /--force|\s-f\b|\s\+/.test(line));
  }

  /** Commits reachable from any ref of the remote whose tree has a conflict marker. */
  commitsWithMarkers(): string[] {
    const shas = Bun.spawnSync(["git", `--git-dir=${this.worker.remote}`, "rev-list", "--all"]);
    if (shas.exitCode !== 0) throw new Error(shas.stderr.toString());
    const commits = new Set(shas.stdout.toString().split("\n").filter(Boolean));
    // Also commits a later force push may have dropped from the branch.
    for (const { after } of this.pushes()) commits.add(after);
    return [...commits].filter((sha) => {
      const exit = this.remoteGit("grep", "-qE", "^(<<<<<<<|=======|>>>>>>>)", sha);
      if (exit > 1) throw new Error(`git grep failed on ${sha}`);
      return exit === 0;
    });
  }

  /** `MERGE_HEAD` files of merges in progress in any repository or worktree of the worker. */
  unfinishedMerges(): string[] {
    return readdirSync(this.worker.workspaceDir, { recursive: true, encoding: "utf8" }).filter(
      (path) => path.endsWith("/MERGE_HEAD"),
    );
  }

  private remoteGit(...args: string[]): number {
    const { exitCode } = Bun.spawnSync(["git", `--git-dir=${this.worker.remote}`, ...args]);
    if (exitCode === null) throw new Error(`git ${args[0]} was killed`);
    return exitCode;
  }

  /** Unknown routes, other egress, and leaked credentials or paths; empty when all is well. */
  violations(): string[] {
    const { worker, github } = this;
    const found = github.unexpectedRequests.map((r) => `unexpected ${r.method} ${r.path}`);
    for (const { method, host } of this.proxy?.requests() ?? []) {
      found.push(`egress ${method} ${host}`);
    }
    const posted = JSON.stringify([
      github.comments,
      github.requests.map((request) => request.body ?? null),
    ]);
    for (const secret of new Set([github.token, encodeURIComponent(github.token)])) {
      if (worker.logs.includes(secret)) found.push("token in worker output");
      if (posted.includes(secret)) found.push("token in a posted body");
      for (const file of filesContaining(worker.root, secret)) found.push(`token in ${file}`);
    }
    if (posted.includes(worker.root)) found.push("local path in a posted body");
    if (!worker.running) found.push("the worker exited");
    return found;
  }

  /** Release everything, each step independently; throws when something is left. */
  async dispose(): Promise<void> {
    const secrets = this.offline.github ? [this.github.token] : [];
    const failure = await releaseAll(
      [
        ["GitHub offline worker", () => this.offline.dispose()],
        ["recording proxy", () => this.proxy?.close()],
      ],
      undefined,
      secrets,
    );
    if (failure) throw failure;
  }
}
