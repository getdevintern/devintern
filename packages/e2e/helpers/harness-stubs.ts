/**
 * Shell stubs that stand in for agent harness CLIs in worker failover tests.
 *
 * A limit stub prints a recognized usage-limit pair and exits non-zero; a
 * delegate stub hands its argv to the deterministic fixture agent. Every stub
 * appends one line to its own invocation log per spawn, so a test can count
 * exactly which harness the worker launched. No real agent CLI, account, model
 * call, or network access is involved.
 */

import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkerFixture, WorkerInjectedTask } from "./worker";

/** Reset hint used when a test does not need the window to elapse. */
export const ONE_HOUR_RESET = "resets in 1 hour";

/**
 * Two lines so the detector matches `Claude usage limit reached` and reads the
 * adjacent reset hint (a single combined sentence is not a recognized limit
 * line). The hint must start with a digit after `resets in`.
 */
function limitLines(resetHint: string): string[] {
  return ["Claude usage limit reached", resetHint];
}

/** Write an executable shell stub. */
function writeStub(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
}

/** Append one line to a stub's invocation log on every spawn. */
function recordInvocation(path: string): string {
  return `printf '%s\\n' invoked >> "${path}"`;
}

/**
 * Shell lines that print the limit pair on stderr and exit non-zero.
 *
 * The pair goes out in one `write`: the CLI latches the first chunk that
 * matches a usage limit, so a reset hint arriving in a later chunk would be
 * dropped. A `printf` builtin writes stderr line by line, which splits the
 * pair under load; `cat` copies the whole heredoc in one write. The heredoc
 * body and terminator must stay unindented, even inside an `if`.
 */
function limitAndExit(resetHint: string): string[] {
  return ["cat >&2 <<'E2E_USAGE_LIMIT'", ...limitLines(resetHint), "E2E_USAGE_LIMIT", "exit 1"];
}

/**
 * Shell lines that report a usage limit the way Claude Code does with
 * stream-json output: a rejected rate-limit event, then a failed result, both
 * on stdout. The wording is deliberately not a known limit message, so only
 * the typed events can classify the run as limited.
 */
function eventLimitAndExit(resetsAt: Date): string[] {
  const session = "00000000-0000-4000-8000-000000000000";
  const events = [
    {
      type: "rate_limit_event",
      session_id: session,
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "five_hour",
        resetsAt: Math.floor(resetsAt.getTime() / 1000),
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 429,
      api_error: "usage_limit_reached",
      result: "Request refused by the fixture",
      session_id: session,
    },
  ];
  return [
    "cat <<'E2E_USAGE_LIMIT'",
    ...events.map((event) => JSON.stringify(event)),
    "E2E_USAGE_LIMIT",
    "exit 1",
  ];
}

/**
 * Shell lines that report a nearly-full quota window the way Claude Code does
 * with stream-json output, while the run itself succeeds via the fixture agent.
 */
function quotaEventThenDelegate(resetsAt: Date): string[] {
  const session = "00000000-0000-4000-8000-000000000000";
  const event = {
    type: "rate_limit_event",
    session_id: session,
    rate_limit_info: {
      status: "allowed_warning",
      rateLimitType: "five_hour",
      resetsAt: Math.floor(resetsAt.getTime() / 1000),
      unifiedWindows: {
        five_hour: {
          utilization: 0.92,
          resetsAt: Math.floor(resetsAt.getTime() / 1000),
          status: "allowed_warning",
        },
      },
    },
  };
  return ["cat <<'E2E_QUOTA_UPDATE'", JSON.stringify(event), "E2E_QUOTA_UPDATE"];
}

/** Stub that reports 92% of the 5h window, then delegates to the fixture agent. */
function createQuotaDelegateStub(
  dir: string,
  name: string,
  invocations: string,
  agentPath: string,
): string {
  const path = join(dir, name);
  writeStub(path, [
    "#!/bin/sh",
    recordInvocation(invocations),
    ...quotaEventThenDelegate(new Date(Date.now() + 2 * 60 * 60_000)),
    delegateTo(agentPath),
  ]);
  return path;
}

/** Stub that reports a usage limit through typed events and exits non-zero. */
function createEventLimitStub(dir: string, name: string, invocations: string): string {
  const path = join(dir, name);
  writeStub(path, [
    "#!/bin/sh",
    recordInvocation(invocations),
    ...eventLimitAndExit(new Date(Date.now() + 60 * 60_000)),
  ]);
  return path;
}

/** Shell line that hands the original argv to the fixture agent. */
function delegateTo(agentPath: string): string {
  return `exec "${process.execPath}" "${agentPath}" "$@"`;
}

/** Stub that only reports an exhausted usage window and exits non-zero. */
export function createLimitStub(
  dir: string,
  name: string,
  invocations: string,
  resetHint: string = ONE_HOUR_RESET,
): string {
  const path = join(dir, name);
  writeStub(path, ["#!/bin/sh", recordInvocation(invocations), ...limitAndExit(resetHint)]);
  return path;
}

/** Fake credential value the secret variant writes; tests assert it never leaves the machine. */
export const FAKE_SECRET_VALUE = "e2e-fake-secret-value-9f3a1c";

/** Shell lines that create `path` (and its parent directory) holding `content`. */
function writeFileLines(path: string, content: string): string[] {
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
  return [`mkdir -p "${dir}"`, `printf '%s\\n' '${content}' > "${path}"`];
}

/** Line an interrupted stub appends to the tracked `README.md`. */
export const PARTIAL_EDIT = "Partial edit by the interrupted agent.";

/**
 * Stub that leaves uncommitted work in its working directory (an edit to a
 * tracked file and a new file; with `secret`, also a `.env`), then reports the
 * limit and exits non-zero. Nothing is committed: the worker has to save it.
 */
export function createPartialWorkLimitStub(
  dir: string,
  name: string,
  invocations: string,
  options: { secret?: boolean } = {},
): string {
  const path = join(dir, name);
  writeStub(path, [
    "#!/bin/sh",
    recordInvocation(invocations),
    `printf '%s\\n' '${PARTIAL_EDIT}' >> README.md`,
    ...writeFileLines("src/partial-work.ts", 'export const partial = "interrupted";'),
    ...(options.secret ? writeFileLines(".env", `API_TOKEN=${FAKE_SECRET_VALUE}`) : []),
    ...limitAndExit(ONE_HOUR_RESET),
  ]);
  return path;
}

/**
 * Stub that records its argv (one argument per line after a `--- spawn` line)
 * on every spawn, reports the limit on its first spawn, and delegates to the
 * fixture agent afterwards. Stands in for Claude Code in a session-resume run.
 */
export function createArgvLimitOnceStub(
  dir: string,
  name: string,
  invocations: string,
  argvLog: string,
  agentPath: string,
): string {
  const path = join(dir, name);
  writeStub(path, [
    "#!/bin/sh",
    recordInvocation(invocations),
    `printf '%s\\n' '--- spawn' "$@" >> "${argvLog}"`,
    `if [ "$(wc -l < "${invocations}")" -le 1 ]; then`,
    ...limitAndExit(ONE_HOUR_RESET),
    "fi",
    delegateTo(agentPath),
  ]);
  return path;
}

/**
 * Like {@link createArgvLimitOnceStub}, but the first spawn also leaves an
 * uncommitted edit to the tracked `README.md` (its working directory is
 * appended to `cwdLog`) before reporting the limit, so the worker has work to
 * save. Later spawns record the same and delegate to the fixture agent.
 */
export function createPartialEditArgvLimitOnceStub(
  dir: string,
  name: string,
  invocations: string,
  argvLog: string,
  cwdLog: string,
  agentPath: string,
): string {
  const path = join(dir, name);
  writeStub(path, [
    "#!/bin/sh",
    recordInvocation(invocations),
    `printf '%s\\n' '--- spawn' "$@" >> "${argvLog}"`,
    `pwd -P >> "${cwdLog}"`,
    `if [ "$(wc -l < "${invocations}")" -le 1 ]; then`,
    `printf '%s\\n' '${PARTIAL_EDIT}' >> README.md`,
    ...limitAndExit(ONE_HOUR_RESET),
    "fi",
    delegateTo(agentPath),
  ]);
  return path;
}

/** The argv of every spawn recorded by {@link createArgvLimitOnceStub}. */
export function recordedSpawnArgv(argvLog: string): string[][] {
  if (!existsSync(argvLog)) return [];
  return readFileSync(argvLog, "utf8")
    .split("--- spawn\n")
    .filter(Boolean)
    .map((chunk) => chunk.split("\n"));
}

/**
 * Stub that prints a finished result and only then reports the limit. With
 * `delegate` the result comes from the fixture agent (which makes the change);
 * otherwise a canned summary is printed and nothing changes. `trailing` is
 * printed between the result and the limit pair (prose means work continued).
 */
export function createFinishedThenLimitStub(
  dir: string,
  name: string,
  invocations: string,
  agentPath: string,
  options: { delegate: boolean; trailing?: string },
): string {
  const path = join(dir, name);
  const result = options.delegate
    ? [`"${process.execPath}" "${agentPath}" "$@" || exit $?`]
    : [
        "cat <<'E2E_RESULT'",
        "<!-- devintern:summary:start -->",
        "## What changed",
        "Nothing needed changing in the stub run.",
        "<!-- devintern:summary:end -->",
        "E2E_RESULT",
      ];
  writeStub(path, [
    "#!/bin/sh",
    recordInvocation(invocations),
    ...result,
    ...(options.trailing ? [`printf '%s\\n' '${options.trailing}'`] : []),
    ...limitAndExit(ONE_HOUR_RESET),
  ]);
  return path;
}

/** Claude Code's report of a provider that refused the host's network. */
export const PROVIDER_REFUSAL =
  "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this " +
  "request came from isn't allowed";

/** Shell lines that end a run the way a refused Claude Code does: a failed 403 result. */
function refuseAndExit(): string[] {
  const result = {
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: 403,
    session_id: "e2e-blocked",
    result: PROVIDER_REFUSAL,
  };
  return ["cat <<'E2E_REFUSAL'", JSON.stringify(result), "E2E_REFUSAL", "exit 1"];
}

/**
 * Stub that the provider refuses while `flagFile` exists (always, without one),
 * and that delegates to the fixture agent otherwise. With `partialWork` it
 * first appends {@link PARTIAL_EDIT} to the tracked `README.md`.
 */
export function createProviderBlockedStub(
  dir: string,
  name: string,
  invocations: string,
  options: { agentPath?: string; flagFile?: string; partialWork?: boolean } = {},
): string {
  const path = join(dir, name);
  const refuse = [
    ...(options.partialWork ? [`printf '%s\\n' '${PARTIAL_EDIT}' >> README.md`] : []),
    ...refuseAndExit(),
  ];
  writeStub(path, [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "1.0.0 (stub)"; exit 0; fi',
    recordInvocation(invocations),
    ...(options.flagFile ? [`if [ -e "${options.flagFile}" ]; then`, ...refuse, "fi"] : refuse),
    ...(options.agentPath ? [delegateTo(options.agentPath)] : []),
  ]);
  return path;
}

/**
 * Stub whose run succeeds through the fixture agent and whose output then ends
 * with the refusal text, as a report quoting it would.
 */
export function createQuotingStub(
  dir: string,
  name: string,
  invocations: string,
  agentPath: string,
): string {
  const path = join(dir, name);
  writeStub(path, [
    "#!/bin/sh",
    recordInvocation(invocations),
    `"${process.execPath}" "${agentPath}" "$@" || exit $?`,
    "cat <<'E2E_QUOTE'",
    PROVIDER_REFUSAL,
    "E2E_QUOTE",
  ]);
  return path;
}

/** Stub that hands the original argv to the deterministic fixture agent. */
export function createDelegateStub(
  dir: string,
  name: string,
  invocations: string,
  agentPath: string,
): string {
  const path = join(dir, name);
  writeStub(path, ["#!/bin/sh", recordInvocation(invocations), delegateTo(agentPath)]);
  return path;
}

/**
 * Stub that reports a usage limit on its first spawn only and delegates to the
 * fixture agent afterwards, standing in for a quota that came back once its
 * window elapsed. The invocation log doubles as the call counter.
 */
export function createLimitOnceStub(
  dir: string,
  name: string,
  invocations: string,
  agentPath: string,
  resetHint: string,
): string {
  const path = join(dir, name);
  writeStub(path, [
    "#!/bin/sh",
    recordInvocation(invocations),
    `if [ "$(wc -l < "${invocations}")" -le 1 ]; then`,
    ...limitAndExit(resetHint),
    "fi",
    delegateTo(agentPath),
  ]);
  return path;
}

/**
 * Stub that reports a usage limit while the `limitFile` exists and delegates to
 * the fixture agent otherwise. A test creates the file to exhaust the harness
 * partway through a worker's life (after it opened a PR, for example) and
 * removes it to give the quota back.
 */
export function createSwitchedLimitStub(
  dir: string,
  name: string,
  invocations: string,
  agentPath: string,
  limitFile: string,
): string {
  const path = join(dir, name);
  writeStub(path, [
    "#!/bin/sh",
    recordInvocation(invocations),
    `if [ -e "${limitFile}" ]; then`,
    ...limitAndExit(ONE_HOUR_RESET),
    "fi",
    delegateTo(agentPath),
  ]);
  return path;
}

/**
 * Stub that records its spawn, then blocks until the `gate` file exists before
 * handing the original argv to the fixture agent. A test holds a run in flight
 * on this harness for as long as it likes, then releases it by creating the
 * gate file. The wait polls the filesystem, so no signal or pipe is needed.
 */
export function createGatedDelegateStub(
  dir: string,
  name: string,
  invocations: string,
  agentPath: string,
  gate: string,
): string {
  const path = join(dir, name);
  writeStub(path, [
    "#!/bin/sh",
    recordInvocation(invocations),
    `while [ ! -e "${gate}" ]; do sleep 0.1; done`,
    delegateTo(agentPath),
  ]);
  return path;
}

export interface FailoverStubs {
  /** Directory holding every stub and invocation log. */
  dir: string;
  primaryInvocations: string;
  fallbackInvocations: string;
  /**
   * File that releases a `gated` fallback (create it to let the blocked run
   * continue). Present for every configuration; only `gated` waits on it.
   */
  fallbackGate: string;
}

export interface ConfigureFailoverOptions {
  /**
   * Fallback (`codex`) behavior: `delegate` to the fixture agent (default),
   * `limit` on every spawn, `limit-once`, which delegates after the first
   * spawn, or `gated`, which delegates only after
   * {@link FailoverStubs.fallbackGate} exists.
   */
  fallback?: "delegate" | "gated" | "limit" | "limit-once";
  /** Reset hint a `limit` or `limit-once` fallback prints; defaults to {@link ONE_HOUR_RESET}. */
  fallbackResetHint?: string;
  /**
   * Primary (`claude-code`) behavior: `limit` on every spawn (default, a text
   * message), `limit-once`, which delegates after the first spawn,
   * `event-limit`, which reports the limit as stream-json events with a reset
   * an hour away, or `quota`, which reports 92% of the 5h window and delegates.
   */
  primary?: "event-limit" | "limit" | "limit-once" | "quota";
  /** Reset hint the primary prints; defaults to {@link ONE_HOUR_RESET}. */
  primaryResetHint?: string;
  /**
   * Builds the primary stub itself, replacing the `primary` choice. Receives
   * the stub directory, its invocation log, and the fixture agent path.
   */
  primaryStub?: (context: { dir: string; invocations: string; agentPath: string }) => string;
  /**
   * Harness name of the fallback chain entry (defaults to `codex`). Its stub
   * is wired through `<HARNESS>_CLI_PATH`, so a sandbox test can put a harness
   * a provider cannot wrap (for example `opencode` under `native`) second.
   */
  fallbackHarness?: string;
}

/**
 * Install the harness stubs and point a `claude-code,<fallback>` chain at them
 * (`claude-code,codex` unless {@link ConfigureFailoverOptions.fallbackHarness}
 * names another fallback).
 *
 * The fixture's `prepare()` pins `AGENT_CLI_PATH` at the fake agent, and that
 * global override wins over every `<HARNESS>_CLI_PATH` during env-driven
 * resolution — including the failover entry. Clearing it is what makes the
 * retry spawn the codex stub instead of the primary again.
 */
export function configureFailover(
  worker: Pick<WorkerFixture, "root" | "env">,
  options: ConfigureFailoverOptions = {},
): FailoverStubs {
  const dir = join(worker.root, "harness-stubs");
  mkdirSync(dir, { recursive: true });
  const agentPath = join(worker.root, "agent.ts");
  const primaryInvocations = join(dir, "claude-code-invocations.txt");
  const fallbackHarness = options.fallbackHarness ?? "codex";
  const fallbackInvocations = join(dir, `${fallbackHarness}-invocations.txt`);
  const fallbackGate = join(dir, `${fallbackHarness}-release`);
  const resetHint = options.primaryResetHint ?? ONE_HOUR_RESET;
  const primary = options.primaryStub
    ? options.primaryStub({ dir, invocations: primaryInvocations, agentPath })
    : options.primary === "limit-once"
      ? createLimitOnceStub(
          dir,
          "claude-code-limit-once.sh",
          primaryInvocations,
          agentPath,
          resetHint,
        )
      : options.primary === "event-limit"
        ? createEventLimitStub(dir, "claude-code-event-limit.sh", primaryInvocations)
        : options.primary === "quota"
          ? createQuotaDelegateStub(dir, "claude-code-quota.sh", primaryInvocations, agentPath)
          : createLimitStub(dir, "claude-code-limit.sh", primaryInvocations, resetHint);
  const fallback =
    options.fallback === "limit"
      ? createLimitStub(
          dir,
          `${fallbackHarness}-limit.sh`,
          fallbackInvocations,
          options.fallbackResetHint ?? ONE_HOUR_RESET,
        )
      : options.fallback === "gated"
        ? createGatedDelegateStub(
            dir,
            `${fallbackHarness}-gated.sh`,
            fallbackInvocations,
            agentPath,
            fallbackGate,
          )
        : options.fallback === "limit-once"
          ? createLimitOnceStub(
              dir,
              `${fallbackHarness}-limit-once.sh`,
              fallbackInvocations,
              agentPath,
              options.fallbackResetHint ?? ONE_HOUR_RESET,
            )
          : createDelegateStub(
              dir,
              `${fallbackHarness}-delegate.sh`,
              fallbackInvocations,
              agentPath,
            );

  delete worker.env.AGENT_CLI_PATH;
  worker.env.AGENT_HARNESS = `claude-code,${fallbackHarness}`;
  worker.env.CLAUDE_CODE_CLI_PATH = primary;
  worker.env[`${fallbackHarness.toUpperCase().replaceAll("-", "_")}_CLI_PATH`] = fallback;
  return { dir, primaryInvocations, fallbackInvocations, fallbackGate };
}

/**
 * {@link configureFailover} for a `webhook serve` environment.
 *
 * `WebhookServerFixture` pins its inert agent stub as `AGENT_CLI_PATH` unless
 * the scenario sets that variable, so it is set to an empty string here (the
 * CLI reads that as unset) instead of being left out.
 */
export function configureWebhookFailover(
  root: string,
  env: Record<string, string>,
  options: ConfigureFailoverOptions = {},
): FailoverStubs {
  const stubs = configureFailover({ root, env }, options);
  env.AGENT_CLI_PATH = "";
  return stubs;
}

/** Number of times a stub was spawned. */
export function invocationCount(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length;
}

/** Run one injected task to settlement and return its run statuses. */
export async function settleInjectedTask(
  worker: WorkerFixture,
  task: WorkerInjectedTask,
  diagnostics: () => string,
  timeoutMs?: number,
): Promise<string[]> {
  const { task: settled, runs } = await worker.waitForSettled(task.id, timeoutMs);
  const detail = () =>
    [
      `injected task #${task.id} (${task.task_key}) settled as "${settled.status}": ${
        settled.message ?? "no message"
      }`,
      `runs: ${JSON.stringify(runs)}`,
      diagnostics(),
    ].join("\n");
  expect(settled.status, detail()).toBe("done");
  return runs.map((run) => run.status);
}

/** Stub invocation counts plus the daemon tail, for assertion messages. */
export function stubDiagnostics(
  worker: WorkerFixture,
  stubs: FailoverStubs,
  extra: () => string[] = () => [],
) {
  return () =>
    [
      `primary invocations: ${invocationCount(stubs.primaryInvocations)}`,
      `fallback invocations: ${invocationCount(stubs.fallbackInvocations)}`,
      ...extra(),
      `rate limits: ${JSON.stringify(worker.rateLimits())}`,
      `active harness: ${worker.activeHarness() ?? "unset"}`,
      worker.tail(),
    ].join("\n");
}

/**
 * Move the deadlines a restarted worker reads: a harness's persisted
 * usage-limit window, and one queued task's deferral backoff. Stop the worker
 * first; a running one holds the window in memory.
 */
export function rescheduleWhileStopped(
  worker: WorkerFixture,
  deadlines: { harness: string; limitedUntil: number; taskId: number; notBefore: number },
): void {
  if (worker.running) throw new Error("Cannot reschedule while the worker is running");
  const db = new Database(worker.dbPath);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const window = db.run("UPDATE webhook_meta SET value = ? WHERE key = ?", [
      String(deadlines.limitedUntil),
      `rate_limit:${deadlines.harness}`,
    ]);
    const task = db.run("UPDATE injected_tasks SET not_before = ? WHERE id = ?", [
      deadlines.notBefore,
      deadlines.taskId,
    ]);
    if (window.changes !== 1 || task.changes !== 1) {
      throw new Error(`No persisted window or queued task to reschedule in ${worker.dbPath}`);
    }
  } finally {
    db.close();
  }
}
