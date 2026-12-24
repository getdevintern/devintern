/**
 * Fixtures for per-repository `AGENT_HARNESS` pin tests.
 *
 * Builds a two-repo {@link WorkerFixture} whose worker chain is `claude-code`
 * and whose second repo pins its own chain in `[repos.env]`. Every harness is
 * a local stub: a recorder that logs its argv then hands it to the
 * deterministic fixture agent, or a usage-limit stub. No real agent CLI,
 * account, model call, or network access is involved.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { recordedArgv, writeArgvRecorder } from "./argv-recorder";
import { createLimitStub } from "./harness-stubs";
import { WorkerFixture } from "./worker";

/** Task body every per-repo test enqueues (the fake agent edits the greeting). */
export const REPO_HARNESS_BODY = "Change the greeting to Hello, world! and run bun test.";

/** Upper-cased `<HARNESS>_CLI_PATH` key for a harness name. */
export function cliPathKey(harness: string): string {
  return `${harness.toUpperCase().replaceAll("-", "_")}_CLI_PATH`;
}

/** TOML lines for a repo's `[repos.env]` table (appended to its `[[repos]]` entry). */
export function reposEnvToml(env: Record<string, string>): string {
  return [
    "[repos.env]",
    ...Object.entries(env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
  ].join("\n");
}

/** Two seeded repos (`repo-a`, `repo-b`); `repo-b` pins its own `[repos.env]`. */
export function repoHarnessWorker(
  pinned: Record<string, string>,
  options: { rootPrefix?: string } = {},
): WorkerFixture {
  return new WorkerFixture({
    rootPrefix: options.rootPrefix ?? "devintern-e2e-repo-harness-",
    repos: ["repo-a", "repo-b"],
    repoTomlExtra: { "repo-b": reposEnvToml(pinned) },
  });
}

/** Directory (created) that holds a test's harness stubs and logs. */
function stubDir(worker: WorkerFixture): string {
  const dir = join(worker.root, "harness-stubs");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Install an argv-recording stub for `harness` and point `<HARNESS>_CLI_PATH`
 * at it. Returns the log path; read it with {@link recordedArgv}.
 */
export function installRecorder(worker: WorkerFixture, harness: string): string {
  const dir = stubDir(worker);
  const log = join(dir, `${harness}-argv.jsonl`);
  const stub = join(dir, `${harness}-recorder.ts`);
  writeArgvRecorder(stub, join(worker.root, "agent.ts"), log);
  worker.env[cliPathKey(harness)] = stub;
  return log;
}

/**
 * Install a usage-limit stub for `harness` and point `<HARNESS>_CLI_PATH` at
 * it. Returns the invocation-log path (see `invocationCount`).
 */
export function installLimiter(worker: WorkerFixture, harness: string): string {
  const dir = stubDir(worker);
  const log = join(dir, `${harness}-invocations.txt`);
  worker.env[cliPathKey(harness)] = createLimitStub(dir, `${harness}-limit.sh`, log);
  return log;
}

/**
 * Make `claude-code` the worker chain. The fixture's global `AGENT_CLI_PATH`
 * is cleared because it would send every harness to the same stub.
 */
export function useWorkerChain(worker: WorkerFixture, chain: string): void {
  delete worker.env.AGENT_CLI_PATH;
  worker.env.AGENT_HARNESS = chain;
}

/** Argv logs flattened to one string per spawn, for substring assertions. */
export function argvLines(log: string): string[] {
  return recordedArgv(log).map((argv) => argv.join("\u0000"));
}

/** Value following `--model` in one argv, if any. */
export function modelOf(argv: string[]): string | undefined {
  const index = argv.indexOf("--model");
  return index === -1 ? undefined : argv[index + 1];
}
