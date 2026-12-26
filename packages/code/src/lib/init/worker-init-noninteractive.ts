/**
 * `devintern worker init --non-interactive`: flag-driven worker setup for
 * coding agents, provisioning scripts, and SSH sessions without a TTY.
 *
 * Runs the wizard's steps (`worker-init-steps.ts`) with flags and the
 * environment as the input source: tracker, `[defaults].task_query`, the
 * current repository, and tracker credentials (environment or a 0600
 * `--env-file`) are validated, saved atomically, and checked like
 * `devintern worker doctor`. Sign-in, relay pairing, and the background
 * service become next steps (`--start` installs the service). This module parses the flags, finishes the
 * report (rollback, next steps, result), and redacts secrets from it.
 */

import { rmSync } from "fs";
import { resolve } from "path";

import type { PendingSignIn } from "../account/cli";
import { parseSignInMethod } from "../account/login-args";
import { shellQuote, workspaceEnvPrefixFor } from "../account/worker-pilot";
import type { ReadinessCheck } from "../observability/readiness";
import {
  blockerNextSteps,
  connectStep,
  failureCodeFor,
  readinessExitCode,
  resultFor,
  runForegroundStep,
  serviceStep,
  tryFirstTaskStep,
  waitingTasksHint,
  signInForGitHubStep,
} from "../observability/readiness-json";
import type { ReadinessResult } from "../observability/readiness-json";
import { parseGitLabHostAliases, parseGitRemoteUrl } from "../code-host/index";
import { checkServiceManager } from "../worker/service";
import { parseEnvFile } from "../workspace/env";
import { resolveWorkspaceDir, workspaceEnvPath } from "../workspace/paths";
import { addRunFirstTask, removeFlagsTryTasks } from "./worker-init-try";
import { workspaceSignedIn } from "./worker-init-activation";
import { errorMessage } from "./worker-init-fs";
import { CREATED_TASKS_DIR_WARNING, removeCreatedTasksDirs } from "./markdown-tasks-dir";
import { rollbackWrites } from "./worker-init-noninteractive-apply";
import type { Plan } from "./worker-init-noninteractive-plan";
import {
  WORKER_INIT_JSON_SCHEMA,
  WORKER_INIT_JSON_VERSION,
} from "./worker-init-noninteractive-types";
import type {
  Env,
  InitCheck,
  InitNextStep,
  InitRepo,
  InitResult,
  InitStartResult,
  NonInteractiveInitArgs,
  NonInteractiveInitDeps,
  NonInteractiveInitReport,
} from "./worker-init-noninteractive-types";
import { COMPLETE_SIGN_IN_AFTER_FIX } from "../observability/next-steps-text";
import { QUERY_LABELS_CHECK } from "./worker-init-query-labels";
import { emptyOutcome, secretValues } from "./worker-init-run";
import type { FlagsRun } from "./worker-init-run";
import { suggestionSteps } from "./worker-init-suggestions";
import { initRerunCommand, runWorkerInitSteps } from "./worker-init-steps";

export { readEnvFile, wrongQueryLanguage } from "./worker-init-noninteractive-plan";
export { initRerunCommand } from "./worker-init-steps";
export {
  WORKER_INIT_JSON_SCHEMA,
  WORKER_INIT_JSON_VERSION,
} from "./worker-init-noninteractive-types";
export type {
  InitCheck,
  InitErrorCode,
  InitNextStep,
  InitRepo,
  InitResult,
  InitStartResult,
  NonInteractiveInitArgs,
  NonInteractiveInitDeps,
  NonInteractiveInitReport,
} from "./worker-init-noninteractive-types";
export {
  WORKER_INIT_LOCK_FILE,
  acquireWorkspaceInitLock,
  condenseMessage,
  removeStaleLock,
} from "./worker-init-fs";

export type { CheckStatus } from "../observability/readiness-json";

/** Exit code for a report: 0 success or unchanged, 2 action required, 1 failure. */
export function initExitCode(result: InitResult): number {
  return result === "unchanged" ? 0 : readinessExitCode(result);
}

const USAGE_HINT = "Run `devintern worker init --help` for options.";

/** Switches that set one boolean field of the parsed flags. */
const BOOLEAN_FLAGS: Record<
  string,
  "repoFromCwd" | "json" | "yes" | "removeEnvFile" | "createLabel" | "start" | "noRelay"
> = {
  "--repo-from-cwd": "repoFromCwd",
  "--json": "json",
  "--yes": "yes",
  "-y": "yes",
  "--remove-env-file": "removeEnvFile",
  "--create-label": "createLabel",
  "--start": "start",
  "--no-relay": "noRelay",
};

/** Parse result: flags, or one error message (`json` tells the caller how to print it). */
export type ParseResult =
  | { ok: true; args: NonInteractiveInitArgs }
  | { ok: false; error: string; json: boolean };

/**
 * Parse `worker init --non-interactive` flags. Secrets are never accepted as
 * flags: anything unknown (e.g. `--jira-token`) is rejected and the error
 * points to the environment and `--env-file`.
 */
export function parseNonInteractiveInitArgs(argv: string[]): ParseResult {
  const args: NonInteractiveInitArgs = { repoFromCwd: false, json: false, yes: false };
  const json = argv.includes("--json");
  let noService = false;
  const valueFlags: Record<string, "tracker" | "taskQuery" | "envFile"> = {
    "--tracker": "tracker",
    "--task-query": "taskQuery",
    "--env-file": "envFile",
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const field = valueFlags[flag];
    if (field) {
      const value = eq > 0 ? raw.slice(eq + 1) : argv[i + 1];
      if (value === undefined || (eq < 0 && value.startsWith("--")) || value.trim() === "") {
        return { ok: false, json, error: `${flag} requires a value. ${USAGE_HINT}` };
      }
      args[field] = value;
      if (eq < 0) i++;
      continue;
    }
    if (flag === "--sign-in") {
      const value = eq > 0 ? raw.slice(eq + 1) : argv[i + 1];
      if (eq < 0) i++;
      const signIn = parseSignInMethod(value);
      if (!signIn.ok) return { ok: false, json, error: signIn.error };
      args.signIn = signIn.login;
      continue;
    }
    if (eq > 0) {
      return { ok: false, json, error: unknownOptionMessage(flag) };
    }
    const booleanField = BOOLEAN_FLAGS[raw];
    if (booleanField) {
      args[booleanField] = true;
      continue;
    }
    switch (raw) {
      case "--non-interactive":
        break;
      case "--no-service":
        // Without --start non-interactive init never installs the service.
        noService = true;
        break;
      case "--customize":
        return {
          ok: false,
          json,
          error:
            "--customize asks each worker setting and needs a terminal; it cannot be combined " +
            `with --non-interactive. Edit workspace.toml instead. ${USAGE_HINT}`,
        };
      default:
        return {
          ok: false,
          json,
          error: raw.startsWith("-")
            ? unknownOptionMessage(raw)
            : `Unexpected argument: ${raw}. ${USAGE_HINT}`,
        };
    }
  }
  if (args.start && noService) {
    return { ok: false, json, error: `--start and --no-service cannot be combined. ${USAGE_HINT}` };
  }
  if (args.removeEnvFile && !args.envFile) {
    return { ok: false, json, error: `--remove-env-file needs --env-file <path>. ${USAGE_HINT}` };
  }
  return { ok: true, args };
}

function unknownOptionMessage(flag: string): string {
  return (
    `Unknown option: ${flag}. Secrets are never accepted as flags: export them in the ` +
    "environment or put them in a file passed with --env-file <path> (mode 0600). " +
    USAGE_HINT
  );
}

/** Replace every secret value from `env` that occurs in `text`. */
export function redactSecrets(text: string, secrets: string[]): string {
  let next = text;
  for (const secret of secrets) {
    if (secret.length >= 4) next = next.split(secret).join("***");
  }
  return next;
}

export { resultFor };

/** A `failure` report with nothing set yet. */
export function emptyInitReport(workspaceDir: string): NonInteractiveInitReport {
  return {
    schema: WORKER_INIT_JSON_SCHEMA,
    version: WORKER_INIT_JSON_VERSION,
    result: "failure",
    workspaceDir,
    tracker: null,
    taskQuery: null,
    repo: null,
    filesWritten: [],
    changed: false,
    persisted: false,
    warnings: [],
    checks: [],
    nextSteps: [],
  };
}

/**
 * Redact secrets from every string in the report except the structured
 * `tracker`, `taskQuery`, and `repo` fields, which are non-secret by design
 * (`repo.remote` already has URL credentials stripped) and which `--json`
 * consumers parse.
 */
function redactReport(
  report: NonInteractiveInitReport,
  secrets: string[],
): NonInteractiveInitReport {
  if (secrets.length === 0) return report;
  const redact = (value: unknown): unknown => {
    if (typeof value === "string") return redactSecrets(value, secrets);
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]));
    }
    return value;
  };
  const redacted = redact(report) as NonInteractiveInitReport;
  return { ...redacted, tracker: report.tracker, taskQuery: report.taskQuery, repo: report.repo };
}

/**
 * Failure report for an error raised outside {@link runNonInteractiveWorkerInit}
 * (for example while loading the environment), with secrets from `env` redacted.
 */
export function unexpectedFailureReport(
  workspaceDir: string,
  error: unknown,
  env: Env = process.env,
): NonInteractiveInitReport {
  return redactReport(
    { ...emptyInitReport(workspaceDir), code: "unexpected_error", error: errorMessage(error) },
    secretValues(env),
  );
}

/**
 * Run non-interactive worker setup end to end. Never prompts or opens a
 * browser; installs and starts the service only with `--start`.
 *
 * Re-running with the same flags changes nothing and reports `unchanged`. A
 * run whose tracker, query, or repository check fails restores what it
 * wrote, so a rejected query or credential never stays in the workspace (a
 * running worker may briefly reload it while the checks run).
 *
 * @returns The report; `result` is `failure` (with a `code`) on bad input or any failed check
 */
export async function runNonInteractiveWorkerInit(
  args: NonInteractiveInitArgs,
  deps: NonInteractiveInitDeps = {},
): Promise<NonInteractiveInitReport> {
  const processEnv = deps.processEnv ?? process.env;
  const workspaceDir = deps.workspaceDir ?? resolveWorkspaceDir();
  const run: FlagsRun = {
    input: "flags",
    args,
    deps,
    cwd: deps.cwd ?? process.cwd(),
    processEnv,
    workspaceDir,
    log: deps.log ?? (() => {}),
    // Redact every value from the environment and --env-file that looks secret,
    // even before the plan exists (a bad input message may echo a value).
    secrets: secretValues(processEnv),
    report: emptyInitReport(workspaceDir),
    writes: [],
    outcome: emptyOutcome(),
  };
  try {
    if (await runWorkerInitSteps(run)) await finishReport(run);
    return redactReport(run.report, run.secrets);
  } catch (error) {
    // `--json` consumers need a document even when something unexpected throws.
    return redactReport(
      { ...run.report, result: "failure", code: "unexpected_error", error: errorMessage(error) },
      run.secrets,
    );
  }
}

/**
 * Checks that judge what this command writes (credentials, query, repository,
 * the config itself). When one fails, the run restores the files it wrote.
 */
const INPUT_CHECKS = new Set([
  "tracker-auth",
  "credentials",
  "github-token",
  "query",
  "repo",
  "workspace-config",
  "work-sources",
]);

/** Why the background service cannot be installed here, or undefined when it can. */
async function serviceUnavailableReason(run: FlagsRun): Promise<string | undefined> {
  const manager = await (run.deps.checkServiceManager ?? (() => checkServiceManager()))();
  return manager.available ? undefined : manager.reason;
}

/** After every step ran: rollback, next steps, the `--env-file`, and the result. */
async function finishReport(run: FlagsRun): Promise<void> {
  const { args, report, workspaceDir } = run;
  const plan = run.plan!;
  const result = resultFor(report.checks);
  // Input the tracker or code host rejected is never kept: fix it and re-run
  // the same command. A host problem (agent CLI, sandbox, license) keeps the
  // configuration, so `worker doctor` confirms the fix.
  report.persisted = true;
  if (report.checks.some((check) => check.status === "fail" && INPUT_CHECKS.has(check.name))) {
    restoreWrites(run);
  }

  const env = {
    ...run.processEnv,
    ...parseEnvFile(workspaceEnvPath(workspaceDir)),
    ...plan.credentialEnv,
  };
  report.nextSteps = nextStepsFor({
    serviceUnavailable: await serviceUnavailableReason(run),
    args,
    cwd: run.cwd,
    workspaceDir,
    // `--repo-from-cwd` (a failed run's re-run command keeps it), or a repository already there.
    hasRepo: args.repoFromCwd || (run.draft?.existing?.repos.length ?? 0) > 0,
    sampleRepo: sampleRepoName(report.repo, run.draft?.existing?.repos ?? []),
    relayCapable: hasRelayRemote(
      [report.repo?.remote, ...(run.draft?.existing?.repos ?? []).map((repo) => repo.remote)],
      env,
    ),
    persisted: report.persisted,
    signIn: report.signIn,
    checks: report.checks,
    checkSteps: run.checkSteps,
    relayConnected: run.outcome.relayConnected,
    queryMatches: run.outcome.queryMatches,
    start: report.start?.result,
    serviceSteps: report.service?.nextSteps ?? [],
    env,
    envFilePath: plan.envFilePath,
    home: run.deps.home,
    which: run.deps.which,
  });
  report.nextSteps = await withDevInternSignIn(run, report.nextSteps);
  addRunFirstTask(run, result);
  if (result === "success") report.nextSteps.push(...(await suggestionSteps(run)));
  handleEnvFile(args, plan, report, result, workspaceDir, run.log);
  report.result = result === "success" && !report.changed ? "unchanged" : result;
  const code = failureCodeFor(report.checks);
  if (code) report.code = code;
}

/**
 * "Sign in with GitHub" needs the DevIntern session. A run whose entitlement
 * needs none (a paid LICENSE_KEY) has no `sign-in` step yet, so it goes first;
 * completing it also pairs the relay, so the `connect` step is dropped.
 */
async function withDevInternSignIn(run: FlagsRun, steps: InitNextStep[]): Promise<InitNextStep[]> {
  if (!steps.some((step) => step.id === "github_authorize")) return steps;
  if (steps.some((step) => step.id === "sign-in" || step.id === "complete-sign-in")) return steps;
  if (await (run.deps.signedIn ?? workspaceSignedIn)(run.workspaceDir)) return steps;
  const first = steps.findIndex((step) => step.id.endsWith("_authorize"));
  const rest = steps.filter((step) => step.id !== "connect");
  return [
    ...rest.slice(0, first),
    signInForGitHubStep(run.workspaceDir, run.deps.home),
    ...rest.slice(first),
  ];
}

/**
 * The repository the sample task targets: the one this run registered
 * (`--repo-from-cwd`), else the first existing one when there are several
 * (`worker add` rejects a missing `--repo` then). Undefined for one repository.
 */
function sampleRepoName(
  registered: InitRepo | null,
  existing: readonly { name: string }[],
): string | undefined {
  if (registered) return registered.name;
  return existing.length > 1 ? existing[0]?.name : undefined;
}

/** Put back what a failed run wrote, and say so. */
function restoreWrites(run: FlagsRun): void {
  const { report, writes } = run;
  removeCreatedDirs(run);
  if (writes.length === 0) return;
  const problems = rollbackWrites(run.workspaceDir, writes);
  report.filesWritten = [];
  report.changed = false;
  report.persisted = problems.length > 0;
  // The token went into the same rolled-back `.env`, so the report must not
  // name a source for a token that is no longer saved.
  delete report.tokenSource;
  report.warnings.push(
    problems.length === 0
      ? "Nothing was saved: the tracker or repository checks failed, so the files this run wrote were restored."
      : `The checks failed, but some files could not be restored: ${problems.join("; ")}`,
  );
  for (const write of writes) run.log(`↩️  Restored ${write.path}`);
}

/** Remove the markdown tasks folder a failed run created, and drop the note that it was. */
function removeCreatedDirs(run: FlagsRun): void {
  removeFlagsTryTasks(run);
  const created = run.createdDirs ?? [];
  if (created.length === 0) return;
  const problems = removeCreatedTasksDirs(created);
  run.report.warnings = run.report.warnings.filter(
    (warning) => !warning.startsWith(CREATED_TASKS_DIR_WARNING),
  );
  for (const problem of problems) run.report.warnings.push(`Could not remove ${problem}`);
  run.createdDirs = [];
}

/** A report check as a readiness row, for the shared next-step builder. */
function asReadinessCheck(check: InitCheck, nextStep?: InitNextStep): ReadinessCheck {
  return {
    ...(nextStep ? { nextStep } : {}),
    id: check.name,
    label: check.label,
    status:
      check.status === "pass" || check.status === "skipped"
        ? "ok"
        : check.status === "warn" || check.status === "action"
          ? check.status
          : "fail",
    detail: check.message,
    ...(check.hint ? { hint: check.hint } : {}),
  };
}

/** Whether any remote is a GitHub or GitLab project, the only hosts the relay pairs. */
function hasRelayRemote(remotes: readonly (string | undefined)[], env: Env): boolean {
  return remotes.some((remote) => {
    const parsed = remote
      ? parseGitRemoteUrl(remote, {
          ...(env.GITLAB_CODE_HOST_URL ? { gitlabBaseUrl: env.GITLAB_CODE_HOST_URL } : {}),
          gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
        })
      : null;
    return parsed?.provider === "github" || parsed?.provider === "gitlab";
  });
}

/** The step that finishes a started sign-in; on a failed run it is told to wait for the fixes. */
function completeSignInStep(
  signIn: { complete: string; confirmationCode: string; url?: string | null },
  afterSignIn: readonly string[],
  failed: boolean,
): InitNextStep {
  const lead = failed ? `${COMPLETE_SIGN_IN_AFTER_FIX} A person` : "A person";
  const run = failed ? "; run this command" : ". Run this command";
  return {
    id: "complete-sign-in",
    message:
      `${lead} opens the sign-in url in any browser and signs in (if the page asks for a ` +
      `code, it is ${signIn.confirmationCode})${run} on this host ` +
      "to wait for that and finish the sign-in" +
      (afterSignIn.length > 0 ? `. It also ${afterSignIn.join(" and ")}` : ""),
    command: signIn.complete,
    ...(signIn.url ? { url: signIn.url } : {}),
  };
}

/**
 * A non-GitHub tracker still runs without the pull request token, so a `gh`
 * token that was not saved comes with the same fix step a required credential
 * failure uses, unless a failure or an earlier step already covers it.
 */
function optionalTokenStep(
  checks: readonly InitCheck[],
  steps: readonly InitNextStep[],
  command: string,
): InitNextStep | null {
  if (checks.some((check) => check.status === "fail")) return null;
  if (steps.some((step) => step.id === "fix-credentials")) return null;
  if (!checks.some((check) => check.name === "github-token" && check.status === "warn")) {
    return null;
  }
  return {
    id: "fix-credentials",
    message:
      "Optional: the GitHub CLI token was not saved. Add a GITHUB_TOKEN that can open pull " +
      "requests to the workspace .env, or pass one with --env-file",
    command,
  };
}

function nextStepsFor(options: {
  args: NonInteractiveInitArgs;
  cwd: string;
  workspaceDir: string;
  hasRepo: boolean;
  /** `--repo` for the `try-first-task` command: `worker add` requires it with several repos. */
  sampleRepo?: string;
  signIn?: PendingSignIn;
  /** False when a failed check made the run restore what it wrote: fixes re-run setup. */
  persisted: boolean;
  /** The report's checks: a failed check withholds `service` and `connect`. */
  checks: readonly InitCheck[];
  /** Steps some checks carry themselves (`linear_authorize`). */
  checkSteps?: ReadonlyMap<InitCheck, InitNextStep>;
  /** A registered repository lives on GitHub or GitLab: `connect` has nothing to pair otherwise. */
  relayCapable: boolean;
  /** The relay step found a pairing: no `connect` step. */
  relayConnected: boolean;
  /** Tasks the query already matches: no `try-first-task` step when there are any. */
  queryMatches?: number;
  /** `--start` outcome: an installed (or deferred) service needs no `service` step. */
  start?: InitStartResult;
  /** Steps the `--start` install reported (e.g. check that the worker finished starting). */
  serviceSteps: readonly InitNextStep[];
  /** Env the harness check resolved `AGENT_HARNESS` from. */
  env: Env;
  envFilePath?: string;
  home?: string;
  which?: (command: string) => string | null;
  /** Why no background service can run here: `run-foreground` replaces `service`. */
  serviceUnavailable?: string;
}): InitNextStep[] {
  const { args, workspaceDir, home } = options;
  const ctx = { cwd: options.cwd, workspaceDir, envFilePath: options.envFilePath, home };
  const failed = options.checks.some((check) => check.status === "fail");
  const rerun = initRerunCommand(args, ctx);
  const steps: InitNextStep[] = [];
  // Completing the sign-in pairs the relay (unless --no-relay) and, with
  // --start, installs and starts the service.
  const afterSignIn = [
    ...(args.noRelay ? [] : ["pairs the relay"]),
    ...(options.start === "after_sign_in" ? ["installs and starts the worker service"] : []),
  ];
  // On a failed run the fix steps come first: completing the sign-in would
  // block on a person while the tracker or repository is still broken, and the
  // re-run reuses the pending sign-in.
  const signInStep = options.signIn
    ? completeSignInStep(options.signIn, afterSignIn, failed)
    : undefined;
  if (signInStep && !failed) steps.push(signInStep);
  const blockers = options.checks
    .filter((check) => check.status === "fail" || check.status === "action")
    .filter(
      (check) => !(options.signIn && check.name === "entitlement" && check.status === "action"),
    )
    .map((check) => asReadinessCheck(check, options.checkSteps?.get(check)))
    // A restored run leaves no workspace for a sign-in to connect: the re-run asks again.
    .filter((check) => options.persisted || check.nextStep?.id !== "github_authorize");
  const blockerSteps = blockerNextSteps(blockers, {
    workspaceDir,
    env: options.env,
    home,
    which: options.which,
    noRelay: args.noRelay,
    fixes: {
      credentials: initRerunCommand(args, ctx, {
        envFile: options.envFilePath ?? "<path>",
      }),
      query: initRerunCommand(args, ctx, { taskQuery: "<query>" }),
      // Nothing was saved: re-run setup, not doctor.
      ...(options.persisted ? {} : { recheck: rerun }),
    },
  });
  // Retrying `service install` cannot work without a service manager.
  steps.push(
    ...blockerSteps.filter(
      (step) => options.serviceUnavailable === undefined || step.id !== "fix-service",
    ),
  );
  const tokenStep = optionalTokenStep(
    options.checks,
    steps,
    initRerunCommand(args, ctx, { envFile: options.envFilePath ?? "<path>" }),
  );
  if (tokenStep) steps.push(tokenStep);
  // Warn-only, so not a blocker above: a label the query names is missing.
  const missingLabel = options.checks.find(
    (check) => check.name === QUERY_LABELS_CHECK && check.status === "warn",
  );
  if (missingLabel) {
    const command = initRerunCommand(args, ctx, { taskQuery: "<query>" });
    if (!steps.some((step) => step.id === "fix-query" && step.command === command)) {
      steps.push({
        id: "fix-query",
        message: `${missingLabel.message}. Re-run setup with the corrected query, or create the label and keep this one`,
        command,
      });
    }
  }
  if (!options.hasRepo) {
    steps.push({
      id: "add-repo",
      message: "Register a repository: run this inside its checkout",
      command: `${workspaceEnvPrefixFor(workspaceDir, home)}devintern worker init --non-interactive --yes --repo-from-cwd --json`,
    });
  }
  if (failed) {
    const mentioned = steps.some((step) => step.command === rerun || step.message.includes(rerun));
    if (!options.persisted && !mentioned) {
      steps.push({
        id: "retry",
        message: "Nothing was saved. After the fixes above, re-run setup",
        command: rerun,
      });
    }
    if (signInStep) steps.push(signInStep);
    return steps;
  }
  if (options.start === "installed") steps.push(...options.serviceSteps);
  else if (options.start !== "after_sign_in") {
    steps.push(
      options.serviceUnavailable !== undefined
        ? runForegroundStep(options.serviceUnavailable)
        : serviceStep(workspaceDir, home),
    );
  }
  // A pending sign-in pairs the relay when it completes; --no-relay leaves it
  // out. That holds whether this run started the sign-in or only reported it
  // as the remaining step, because `worker login` always pairs after sign-in.
  const signInPending =
    options.signIn !== undefined ||
    options.checks.some((check) => check.name === "entitlement" && check.status === "action");
  if (!options.relayConnected && !signInPending && !args.noRelay && options.relayCapable) {
    steps.push(connectStep(workspaceDir, home));
  }
  // Optional and last, once nothing but starting the worker is left; flags
  // mode never creates a sample automatically.
  const linearPending = options.checks.some(
    (check) => check.name === "credentials" && check.status === "action",
  );
  const agentSignedOut = options.checks.some(
    (check) => check.name === "harness" && check.status === "action",
  );
  const tasksWaiting = waitingTasksHint(options.queryMatches);
  if (options.hasRepo && !signInPending && !linearPending && !agentSignedOut && !tasksWaiting) {
    steps.push(tryFirstTaskStep(workspaceDir, options.sampleRepo, home));
  }
  return steps;
}

/**
 * The `--env-file` is the user's file: say it can go once its values are
 * saved, or delete it when `--remove-env-file` asked for that. Never deleted
 * after a failure, and never touched when nothing was saved or when it is the
 * workspace `.env` itself.
 */
function handleEnvFile(
  args: NonInteractiveInitArgs,
  plan: Plan,
  report: NonInteractiveInitReport,
  result: ReadinessResult,
  workspaceDir: string,
  log: (message: string) => void,
): void {
  const path = plan.envFilePath;
  const workspaceEnv = workspaceEnvPath(workspaceDir);
  if (!path || !report.persisted || resolve(path) === resolve(workspaceEnv)) return;
  if (args.removeEnvFile && result !== "failure") {
    try {
      rmSync(path, { force: true });
      report.envFileRemoved = true;
      log(`🗑️  Removed ${path} (--remove-env-file); the values are saved in ${workspaceEnv}`);
    } catch (error) {
      report.warnings.push(`Could not remove ${path}: ${errorMessage(error)}`);
    }
    return;
  }
  report.warnings.push(
    `${path} still holds the credentials; they are saved in ${workspaceEnv} now. Delete it when ` +
      `you no longer need it (rm ${shellQuote(path)}), or pass --remove-env-file next time.`,
  );
}
