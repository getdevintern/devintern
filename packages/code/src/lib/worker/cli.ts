import { existsSync } from "fs";
import { dirname, resolve } from "path";
import { activateWorkerTrial, checkLicense, requireLicense } from "@devintern/license-check";
import { PromptAttemptsExceededError } from "@devintern/task-trackers";
import {
  VERSION,
  enforceLicenseOrExit,
  loadEnvironment,
  loadSupabaseConfig,
} from "../cli/bootstrap";
import { isPromptAbort } from "../cli/prompt-abort";
import { exitAfterFlush, redirectConsoleToStderr, writeStdout } from "../cli/stdio";
import { flushAnalytics, trackWorkerConnect } from "../observability/analytics";
import { initSentryOnce } from "../observability/sentry-init";
import { beginSetupFunnel } from "../observability/setup-funnel";
import { TaskTrackerManager } from "../trackers/manager";
import { applyWorkspaceProcessEnv } from "../workspace/env";
import { stripTaskThreadEnv } from "../notifications/task-thread-target";
import {
  ensureWorkspaceCodeState,
  resolveWorkspaceDir,
  workspaceCodeStateDir,
  workspaceConfigPath,
} from "../workspace/paths";
import { setLicenseScope } from "../config/license-scope";
import { startWorkerCapture } from "../observability/worker-capture";
import { sweepStaleDevinternTempDirs } from "../utils/temp-cleanup";
import { parseRunNowArgs, runWorkerRunNow } from "./run-now";
import {
  armWorkerStartupGuard,
  checkLicenseWaitingForSignInServer,
  exitWorkerStartupPermanently,
  isPermanentLicenseDenial,
} from "./startup";

export { parseRunNowArgs, runWorkerRunNow };

/** Read-only dashboard subcommands (kept in sync with `WORKER_READ_COMMANDS`; loaded lazily). */
const WORKER_READ_SUBCOMMANDS = new Set([
  "runs",
  "stats",
  "automations",
  "prs",
  "queue",
  "status",
  "overview",
  "logs",
  "plans",
  "suggestions",
  "advise",
]);

/** Sign in to the selected worker workspace without changing project login. */
async function runWorkerLoginSubcommand(args: string[]): Promise<never> {
  const { runLoginCommand } = await import("../account/cli");
  const { WORKER_LOGIN_COMMAND, workerLoginCommandFor } = await import("../account/worker-pilot");
  if (hasHelpArg(args)) {
    return runLoginCommand(["devintern", "login", "--help"], undefined, WORKER_LOGIN_COMMAND);
  }
  let workspacePath: string | undefined;
  const loginArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value = arg === "--workspace" ? args[++i] : arg.slice("--workspace=".length);
      if (!value || value.startsWith("-")) {
        console.error("❌ --workspace requires a path to workspace.toml.");
        process.exit(1);
      }
      workspacePath = value;
    } else {
      loginArgs.push(arg);
    }
  }
  const workspaceDir = workspacePath ? dirname(resolve(workspacePath)) : resolveWorkspaceDir();
  const configPath = workspacePath ? resolve(workspacePath) : workspaceConfigPath(workspaceDir);
  if (!existsSync(configPath)) {
    console.error(
      `❌ No workspace.toml at ${configPath}. Set up the worker first: devintern worker init`,
    );
    process.exit(1);
  }
  ensureWorkspaceCodeState(workspaceDir);
  const stateDir = workspaceCodeStateDir(workspaceDir);
  return runLoginCommand(
    ["devintern", "login", ...loginArgs],
    stateDir,
    workerLoginCommandFor(configPath),
    {
      // Signed in: pair the relay, and start a service `worker init --start` deferred.
      afterSignIn: async (ctx) => {
        const { runWorkerSignInFollowUp } = await import("../init/worker-sign-in-followup");
        return { ...(await runWorkerSignInFollowUp({ ...ctx, workspaceDir, configPath })) };
      },
      currentUser: async () => {
        const [{ getAuthenticatedUser }, { loadSupabaseConfig }] = await Promise.all([
          import("@devintern/auth"),
          import("../cli/bootstrap"),
        ]);
        return getAuthenticatedUser(loadSupabaseConfig(stateDir));
      },
    },
  );
}

/** True when `args` contains a `--help`/`-h` flag. */
function hasHelpArg(args: string[]): boolean {
  return args.some((arg) => arg === "--help" || arg === "-h");
}

/**
 * Configure relay-backed integrations or a directly polled Sentry or Datadog monitor via
 * `devintern worker connect [target]`.
 */
async function runWorkerConnectSubcommand(args: string[]): Promise<never> {
  const { runWorkerConnectCommand, parseConnectArgs, WORKER_CONNECT_TARGETS } =
    await import("../init/worker-connect");
  // Parse once and hand the result to the command, so attribution and
  // execution cannot drift. Arg errors (`--team` with no value) and unknown
  // targets stay out of analytics: the command reports them, and tracking only
  // allowlisted targets keeps the funnel low-cardinality.
  const parsed = parseConnectArgs(args);
  const shouldTrack =
    !parsed.error &&
    !parsed.help &&
    parsed.target !== "status" &&
    WORKER_CONNECT_TARGETS.has(parsed.target);
  const exitCode = await runWorkerConnectCommand(args, { parsed });
  if (shouldTrack) {
    await trackWorkerConnect({
      target: parsed.target,
      outcome: exitCode === 0 ? "succeeded" : "failed",
    });
  }
  await flushAnalytics();
  return exitAfterFlush(exitCode);
}

/** Create `~/.devintern/workspace.toml` and the shared `.env` without the wizard. */
async function runWorkerScaffoldSubcommand(args: string[]): Promise<never> {
  if (hasHelpArg(args)) {
    console.log("Usage: devintern worker scaffold");
    console.log("");
    console.log("Create ~/.devintern/workspace.toml and the shared .env without the wizard.");
    process.exit(0);
  }
  const { runWorkerScaffold } = await import("../workspace/init");
  process.exit(runWorkerScaffold());
}

/** Add the current Git repository to the worker workspace. */
async function runWorkerAddRepoSubcommand(args: string[]): Promise<never> {
  if (hasHelpArg(args)) {
    console.log("Usage: devintern worker add-repo");
    console.log("");
    console.log("Add the current Git repository to the worker workspace.");
    process.exit(0);
  }
  const { runWorkerAddRepo } = await import("../workspace/init");
  process.exit(await runWorkerAddRepo(process.cwd()));
}

/**
 * `devintern worker add` — enqueue a one-off task for a workspace repo
 * without a tracker ticket.
 */
async function runWorkerAddSubcommand(args: string[]): Promise<never> {
  const { runWorkerAdd } = await import("../workspace/add-command");
  process.exit(await runWorkerAdd(args));
}

/** `devintern worker cancel <taskKey>` — withdraw a pending or stop a running task. */
async function runWorkerCancelSubcommand(args: string[]): Promise<void> {
  const { runWorkerCancel } = await import("../workspace/cancel-command");
  // `--no-wait` on a stale pid hands the stop to a detached process, or (when
  // that cannot start) finishes it from a background timer here. Set the exit
  // code instead of calling process.exit so a fallback timer can finish first;
  // every other path has no pending handles and exits immediately anyway.
  process.exitCode = await runWorkerCancel(args);
}

/** `devintern worker wait <taskKey>...` — wait for delegated tasks to settle. */
async function runWorkerWaitSubcommand(args: string[]): Promise<never> {
  const { runWorkerWait } = await import("../workspace/wait-command");
  process.exit(await runWorkerWait(args));
}

/** `devintern worker task <update|show> <taskKey>` — edit or inspect an ad-hoc task. */
async function runWorkerTaskSubcommand(args: string[]): Promise<never> {
  const { runWorkerTaskCommand } = await import("../workspace/task-command");
  process.exit(await runWorkerTaskCommand(args));
}

/** `devintern worker harness clear-limit <harness>` — clear a usage-limit window. */
async function runWorkerHarnessSubcommand(args: string[]): Promise<never> {
  const { runWorkerHarnessCommand } = await import("../workspace/harness-command");
  process.exit(await runWorkerHarnessCommand(args));
}

/**
 * `devintern worker run-now` — ask a running workspace worker for one immediate
 * drain, bypassing working windows without editing them.
 */
async function runWorkerRunNowSubcommand(args: string[]): Promise<never> {
  process.exit(runWorkerRunNow(args));
}

/**
 * `devintern worker doctor` — side-effect-free preflight answering whether
 * this workspace can acquire and run work right now. Never starts the daemon.
 */
async function runWorkerDoctorSubcommand(args: string[]): Promise<never> {
  if (hasHelpArg(args)) {
    console.log(
      "Usage: devintern worker doctor [--workspace <path>] [--offline] [--json] [--test-notifications]",
    );
    console.log("");
    console.log("Check whether this worker workspace can acquire and run work right now:");
    console.log("workspace.toml, per-team tracker credentials, ready-tasks query dry-runs,");
    console.log("repository access, automation entitlement, harness and sandbox, and the");
    console.log("dashboard port, and notification channels. Changes nothing and does not");
    console.log("start the worker (--test-notifications sends one test message per channel).");
    console.log("Exits 1 when a check fails, 2 when the only thing left is a step for you");
    console.log("(signing in to start the Worker Pilot), and 0 when ready.");
    console.log("");
    console.log("Options:");
    console.log("  --workspace <path>  Use this workspace.toml (default: ~/.devintern/");
    console.log("                      workspace.toml, or DEVINTERN_WORKSPACE_DIR)");
    console.log("  --offline           Skip query, repository, and license checks (no network)");
    console.log("  --json              Print one JSON document (schema devintern.worker-doctor)");
    console.log(
      "                      with result, setup (complete once a worker runs), checks,\n                      and nextSteps instead of the checklist",
    );
    console.log("  --test-notifications  Send a test message through each [notifications] channel");
    console.log("  -h, --help          Display this help message");
    process.exit(0);
  }
  let workspacePath: string | undefined;
  let offline = false;
  let testNotifications = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--workspace") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        console.error("❌ --workspace requires a path to workspace.toml.");
        process.exit(1);
      }
      workspacePath = value;
      i++;
    } else if (arg === "--offline") {
      offline = true;
    } else if (arg === "--test-notifications") {
      testNotifications = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      console.error(`❌ Unknown option for worker doctor: ${arg}`);
      console.error("   Run `devintern worker doctor --help` for usage.");
      process.exit(1);
    }
  }

  const workspaceDir = workspacePath ? dirname(resolve(workspacePath)) : resolveWorkspaceDir();
  if (json) {
    const { collectWorkerDoctorChecks } = await import("../observability/worker-readiness");
    // Mirror the daemon: shared workspace values (AGENT_HARNESS, AGENT_CLI_PATH,
    // LICENSE_KEY, ...) apply to this process. Only process.env changes.
    const processEnv = { ...process.env };
    try {
      applyWorkspaceProcessEnv(workspaceDir);
    } catch {
      // Unreadable workspace .env: the config check reports the workspace state.
    }
    const checks = await collectWorkerDoctorChecks(
      { workspacePath, offline, testNotifications },
      { processEnv },
    );
    const { buildWorkerDoctorReport, readinessExitCode } =
      await import("../observability/readiness-json");
    const { loadWorkerPlan } = await import("../observability/worker-plan");
    const { checkServiceManager } = await import("./service");
    const manager = await checkServiceManager();
    const document = buildWorkerDoctorReport(checks, {
      serviceUnavailable: manager.available ? undefined : manager.reason,
      workspaceDir,
      offline,
      env: { ...process.env },
      plan: loadWorkerPlan(workspaceDir, workspacePath, { ...process.env }),
    });
    console.log(JSON.stringify(document, null, 2));
    process.exit(readinessExitCode(document.result));
  }
  const { runWorkerDoctorText } = await import("../observability/worker-doctor-text");
  const result = await runWorkerDoctorText(workspaceDir, {
    workspacePath,
    offline,
    testNotifications,
  });
  // 2: nothing is broken, but a step is left (sign in to start the Worker Pilot).
  process.exit(result.exitCode);
}

const WORKER_INIT_USAGE = [
  "Usage: devintern worker init [--customize] [--no-service] [--no-relay]",
  "       devintern worker init --non-interactive --tracker <id> [--task-query <query>]",
  "                             [--repo-from-cwd] [--env-file <path>] [--yes]",
  "                             [--sign-in <method>] [--start] [--no-relay]",
  "                             [--remove-env-file] [--create-label] [--json]",
  "",
  "Interactively configure unattended automation and a native user service.",
  "",
  "Checks this host (agent CLI, git, service manager) first, then writes the",
  "recommended worker settings to a new workspace without asking.",
  "",
  "With Linear it offers Connect with Linear (recommended, a workspace admin",
  "approves) or an API key. Without a terminal and without LINEAR_API_KEY, setup",
  "is saved and a linear_authorize next step connects it. With --no-relay, or a",
  "relay without Linear sign-in, LINEAR_API_KEY or an existing connection is needed.",
  "",
  "GitHub sign-in comes first. Without a terminal, a `gh` token is used only with",
  "--no-relay or a relay without GitHub sign-in; otherwise a github_authorize next",
  "step connects GitHub. A GITHUB_TOKEN you provide is always used.",
  "",
  "Options:",
  "  --customize         Ask each worker setting (CI repair, conflicts, active hours)",
  "                      and offer Sentry auto-fixes instead of the recommended settings;",
  "                      a first GitHub Issues setup also asks the repository and status labels",
  "  --no-service        Skip the install-and-launch offer for the systemd/launchd service",
  "  --no-relay          Do not pair the DevIntern relay after signing in (polling only)",
  "",
  "Non-interactive mode (coding agents, scripts, SSH without a TTY):",
  "  --non-interactive   Set up from flags; never prompts (signs in only with --sign-in,",
  "                      installs the service only with --start)",
  "  --tracker <id>      Tracker the worker polls (jira, linear, github, ...), or `try` for\n                      Markdown tasks the agent suggests for this repo (see docs)",
  "  --task-query <q>    Ready-tasks query, written to [defaults].task_query; a new",
  "                      workspace or another --tracker than the saved one",
  "                      defaults to open tickets labeled devintern",
  "                      (status=todo for markdown; asana has no default)",
  "  --create-label      Create the devintern label if the tracker lacks it (github, gitlab)",
  "  --repo-from-cwd     Register the current Git repository (uses its origin remote)",
  "  --env-file <path>   Read credentials from this file (mode 0600) and save them",
  "                      to the workspace .env; otherwise they come from the environment",
  "  --yes               Update an existing workspace.toml (other settings are kept);",
  "                      not needed to re-run with the same flags (reports unchanged)",
  "  --sign-in <method>  If sign-in is needed, start it without waiting (github, google,",
  "                      x, or your email address) and print the address to open",
  "  --start             When the checks pass, install and start the background service;",
  "                      when only signing in is left, `worker login` does it after signing in",
  "  --no-relay          Leave relay pairing out (the completing `worker login` skips it too)",
  "  --remove-env-file   Delete the --env-file once its values are saved (otherwise",
  "                      it is left in place and the output says it can be deleted)",
  "  --json              Print one JSON document with checks, files, and next steps",
  "",
  "Exit codes: 0 ready or unchanged, 2 only a step for you is left (sign in to start",
  "the 14-day free Worker Pilot, no card required, or connect Linear), 1 a check failed",
  "or the input was invalid. A rejected credential, query, or repository is never saved.",
  "",
  "Secrets are never accepted as flags. See https://devintern.com/docs/code/worker-setup",
].join("\n");

/** `worker init --non-interactive`: flag-driven setup plus doctor checks. */
async function runWorkerInitNonInteractive(args: string[]): Promise<never> {
  const {
    initExitCode,
    parseNonInteractiveInitArgs,
    runNonInteractiveWorkerInit,
    unexpectedFailureReport,
    emptyInitReport,
  } = await import("../init/worker-init-noninteractive");
  const { renderNonInteractiveReport } = await import("../init/worker-init-noninteractive-text");
  const parsed = parseNonInteractiveInitArgs(args);
  if (!parsed.ok) {
    if (parsed.json) {
      const { schema, version, result, ...rest } = emptyInitReport(resolveWorkspaceDir());
      const doc = {
        schema,
        version,
        result,
        error: parsed.error,
        code: "invalid_arguments",
        ...rest,
      };
      writeStdout(`${JSON.stringify(doc, null, 2)}\n`);
    } else {
      console.error(`❌ ${parsed.error}`);
    }
    return exitAfterFlush(1);
  }
  const { json } = parsed.args;
  if (json) {
    // stdout carries only the JSON document; route library chatter to stderr.
    redirectConsoleToStderr(["log", "info", "warn", "debug"]);
  }
  const { trackWorkerInitCompleted, trackWorkerInitFailed, trackWorkerInitStarted } =
    await import("../observability/analytics");
  let report: Awaited<ReturnType<typeof runNonInteractiveWorkerInit>>;
  try {
    // Load .env before any analytics call so its telemetry opt-out applies.
    loadEnvironment();
    beginSetupFunnel();
    trackWorkerInitStarted("non_interactive");
    const { runReadOnlyScan } = await import("../init/try-runtime");
    report = await runNonInteractiveWorkerInit(parsed.args, {
      log: json ? undefined : (message) => console.log(message),
      tryMode: { scan: runReadOnlyScan },
      suggestions: {},
    });
  } catch (error) {
    // Still emit a (redacted) failure document so --json stdout stays parseable.
    report = unexpectedFailureReport(resolveWorkspaceDir(), error);
  }
  if (report.error) {
    trackWorkerInitFailed("non_interactive_input", "non_interactive", report.code);
  } else
    trackWorkerInitCompleted({
      tracker: report.tracker ?? "unknown",
      relayConnect: "skipped",
      serviceInstall:
        report.start?.result === "installed"
          ? "installed"
          : report.start?.result === "failed"
            ? "failed"
            : "skipped",
      githubApp: "skipped",
      source: "non_interactive",
      outcome:
        report.result === "success" || report.result === "unchanged"
          ? "succeeded"
          : report.result === "action_required"
            ? "action_required"
            : "failed",
    });
  if (json) {
    writeStdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const lines = renderNonInteractiveReport(report);
    (report.error ? console.error : console.log)(lines.join("\n"));
  }
  await flushAnalytics();
  return exitAfterFlush(initExitCode(report.result));
}

/** Interactively configure unattended automation and a native user service. */
async function runWorkerInitSubcommand(args: string[]): Promise<never> {
  if (hasHelpArg(args)) {
    console.log(WORKER_INIT_USAGE);
    process.exit(0);
  }
  if (args.includes("--non-interactive")) return runWorkerInitNonInteractive(args);
  const nonInteractiveOnly = args.find((arg) =>
    [
      "--tracker",
      "--task-query",
      "--repo-from-cwd",
      "--env-file",
      "--json",
      "--yes",
      "--sign-in",
      "--remove-env-file",
      "--create-label",
      "--start",
    ].includes(arg.split("=")[0]),
  );
  if (nonInteractiveOnly) {
    console.error(`❌ ${nonInteractiveOnly.split("=")[0]} needs --non-interactive.`);
    console.error("   Run `devintern worker init --help` for options.");
    process.exit(1);
  }
  const exitCode = await runInteractiveWorkerInit(args);
  await flushAnalytics();
  process.exit(exitCode);
}

/**
 * The interactive `worker init` wizard with its production dependencies,
 * without the process exit (`devintern init` runs it too when the user
 * chooses a worker).
 *
 * @param args - `worker init` arguments (`--customize`, `--no-service`)
 * @returns 0 ready, 2 only sign-in is left, 1 a check failed or setup stopped
 */
export async function runInteractiveWorkerInit(args: string[]): Promise<number> {
  loadEnvironment();
  const { checkWorkerEntitlement, reportWorkerInitAbort, runWorkerInit } =
    await import("../init/worker-init");
  const { defaultDevinternLabelOps } = await import("../init/worker-init-label");
  const { defaultSampleTicketOps } = await import("../init/worker-init-first-task");
  const { isInteractive } = await import("../init/wizard");
  const { defaultTryDeps } = await import("../init/try-runtime");
  if (!isInteractive(args, process.stdin)) {
    console.log("❌ 'devintern worker init' needs a terminal for its prompts.");
    console.log("   Without one, use the flag-driven mode, for example:");
    console.log(
      '   devintern worker init --non-interactive --tracker jira --task-query "<query>" --repo-from-cwd',
    );
    console.log("   Run `devintern worker init --help` for every option.");
    return 1;
  }
  const trackerManager = new TaskTrackerManager();
  let exitCode = 1;
  try {
    const noService = args.some((arg) => arg === "--no-service");
    const result = await runWorkerInit({
      noService,
      noRelay: args.some((arg) => arg === "--no-relay"),
      customize: args.includes("--customize"),
      checkHost: async () => {
        const { defaultCheckHost } = await import("../init/worker-init-host");
        return defaultCheckHost({ noService });
      },
      devinternLabelOps: defaultDevinternLabelOps,
      githubSignIn: {},
      firstTask: { sampleTicketOps: defaultSampleTicketOps },
      suggestions: {},
      tryMode: defaultTryDeps(),
      dryRunQuery: async (query) => {
        // A fresh client each time: going back to the tracker step can change the credentials.
        trackerManager.reset();
        const result = await trackerManager.getClient().searchTasks(query);
        return result.tasks.length;
      },
      checkAutomationLicense: async (workspaceDir, onFreeTier) => {
        const license = await checkWorkerEntitlement(workspaceDir);
        if (license.valid && license.scope === "public-repos") onFreeTier?.();
        return license.valid ? null : license.message;
      },
      collectReadiness: async (workspaceDir) => {
        const { collectWorkerDoctorChecks } = await import("../observability/worker-readiness");
        // Same environment `worker doctor` sees: the workspace .env on top.
        const processEnv = { ...process.env };
        try {
          applyWorkspaceProcessEnv(workspaceDir);
        } catch {
          // Unreadable workspace .env: the config check reports it.
        }
        return collectWorkerDoctorChecks(
          {
            workspacePath: workspaceConfigPath(workspaceDir),
            noRelay: args.includes("--no-relay"),
          },
          { processEnv, checkEntitlement: checkWorkerEntitlement },
        );
      },
    });
    // Same codes as `worker init --non-interactive`: 0 ready, 2 only sign-in
    // is left, 1 a blocking check failed (or setup did not finish).
    exitCode = !result.ok ? 1 : result.ready ? 0 : result.signInOnly ? 2 : 1;
  } catch (error) {
    if (isPromptAbort(error)) {
      // The wizard already said setup paused and where the answers were saved.
      exitCode = reportWorkerInitAbort(error, console.log);
    } else if (error instanceof PromptAttemptsExceededError) {
      console.error(`\n❌ ${error.message}; setup stopped. Re-run \`devintern worker init\`.`);
      exitCode = 1;
    } else {
      throw error;
    }
  }
  return exitCode;
}

/** Parse daemon flags, load the workspace, gate on license, and run the worker. */
async function runWorkerDaemon(args: string[]): Promise<void> {
  let verbose = false;
  let workspacePath: string | undefined;

  const removedWorkerFlags: Record<string, string> = {
    "--listen": "Use the workspace worker or `devintern webhook serve`.",
    "--no-workspace": "Use the workspace worker or `devintern webhook serve`.",
    "--port": "Use the workspace worker or `devintern webhook serve`.",
    "--host": "Use the workspace worker or `devintern webhook serve`.",
    "--query": "Set [defaults].task_query in workspace.toml.",
    "--interval": "Set [defaults].poll_interval in workspace.toml.",
    "--ui": "The dashboard is on by default. Set [workspace].dashboard = false to disable it.",
    "--no-ui": "Set [workspace].dashboard = false in workspace.toml.",
    "--ui-port": "Set [workspace].dashboard_port in workspace.toml.",
    "--sandbox": "Set AGENT_SANDBOX in the workspace .env.",
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    const removed = removedWorkerFlags[arg];
    if (removed) {
      console.error(`❌ ${arg} has been removed from devintern worker.`);
      console.error(`   ${removed}`);
      process.exit(1);
    }
    if (arg === "--workspace") {
      if (!args[i + 1] || args[i + 1].startsWith("-")) {
        console.error("❌ --workspace requires a path to workspace.toml.");
        process.exit(1);
      }
      workspacePath = args[i + 1];
      i++;
    } else if (arg === "-v" || arg === "--verbose") {
      verbose = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: devintern worker [init|login|scaffold|add-repo|add|cancel|task|harness|run-now|restart|doctor|proposals] [options]",
      );
      console.log("       devintern worker connect [target] [--workspace <path>]");
      console.log(
        "       devintern worker service <install|start|stop|restart|status|uninstall|logs>",
      );
      console.log(
        "       devintern worker <runs|stats|automations|prs|queue|status|overview|logs|plans|suggestions|advise> [--json]",
      );
      console.log("       devintern worker report [options]");
      console.log("");
      console.log("Run the devintern worker daemon. The worker acquires events (reviews on");
      console.log("the agent's PRs, ready tasks from your tracker) and executes them locally.");
      console.log("`worker connect` configures relay integrations and Sentry auto-fixes;");
      console.log("see `devintern worker connect --help` for targets and options.");
      console.log("");
      console.log("Unattended runs require automation access. A signed-in workspace runs the");
      console.log("no-card Worker Pilot for 14 days (no task limit) until a license is added.");
      console.log("");
      console.log("Configure polling, the dashboard, and per-task flags in workspace.toml");
      console.log("(~/.devintern/workspace.toml). See `devintern worker init`.");
      console.log("");
      console.log("Subcommands:");
      console.log("  init                Guided unattended setup: tracker, workspace, ready-tasks");
      console.log(
        "                      query, operating policy, optional Sentry, and license check",
      );
      console.log("  login               Sign in for this worker workspace");
      console.log("  scaffold            Create workspace.toml and the shared .env only");
      console.log("  add-repo            Add the current repository to the worker workspace");
      console.log("  add                 Enqueue a one-off task for a workspace repo");
      console.log("  cancel              Cancel a pending task, or stop a running one");
      console.log("  task                Edit a pending task or show its full details");
      console.log("  wait                Wait for ad-hoc tasks to settle and report their results");
      console.log("  harness             Manage agent harness usage limits");
      console.log("  connect             Configure relay integrations or Sentry auto-fixes");
      console.log("  run-now             One immediate drain, ignoring working windows");
      console.log("  restart             Restart the worker after running jobs finish");
      console.log("  doctor              Check workspace readiness without starting the worker");
      console.log("  access              Manage dashboard access tokens (access token --help)");
      console.log("  service             Install, start, stop, or inspect the background service");
      console.log(
        "  proposals           Review and apply changes proposed through `devintern mcp`",
      );
      console.log("");
      console.log("Orchestrator plans (`devintern worker plans --help`):");
      const { PLAN_ACTION_HELP_LINES } = await import("./plans-command");
      for (const line of PLAN_ACTION_HELP_LINES) console.log(line);
      console.log("");
      console.log("Read-only dashboard data (no dashboard, worker, or network needed; --json");
      console.log("prints the matching /api response body):");
      const { WORKER_READ_HELP_LINES } = await import("./dashboard-read-cli");
      for (const line of WORKER_READ_HELP_LINES) console.log(line);
      console.log("");
      console.log("Delivery report (reads pull request titles from the code host):");
      console.log(
        "  report              What was delivered in one repository, as Markdown for a client",
      );
      console.log(
        "                      or manager (`devintern report` files a bug report instead)",
      );
      console.log("");
      console.log("Options:");
      console.log("  --workspace <path>  Use this workspace.toml (default: ~/.devintern/");
      console.log("                      workspace.toml, or DEVINTERN_WORKSPACE_DIR)");
      console.log("  -v, --verbose       Verbose logging");
      console.log("  -h, --help          Display this help message");
      process.exit(0);
    } else if (!arg.startsWith("-")) {
      console.error(`❌ Unknown worker command: ${arg}`);
      console.error("   Run `devintern worker --help` for available commands.");
      process.exit(1);
    }
  }

  const { hasWorkspace, resolveWorkspaceDir } = await import("../workspace/paths");
  const workspaceMode = Boolean(workspacePath) || hasWorkspace();
  if (!workspaceMode) {
    console.error("❌ No workspace configured. Run `devintern worker init` first.");
    process.exit(1);
  }

  // Workspace credentials must be available before the license gate. This
  // matters for native services, whose working directory is the workspace
  // home rather than a source checkout.
  const selectedWorkspaceDir = workspacePath
    ? dirname(resolve(workspacePath))
    : resolveWorkspaceDir();
  // Capture output and arm the startup record before anything can fail, so a
  // license or config failure under a service lands in worker.*.log and in
  // `worker status` / `worker service status`, not only in the journal.
  // startWorker() reuses this capture.
  try {
    startWorkerCapture(selectedWorkspaceDir);
  } catch {
    // Never block the daemon on log capture.
  }
  armWorkerStartupGuard(selectedWorkspaceDir);
  ensureWorkspaceCodeState(selectedWorkspaceDir);
  applyWorkspaceProcessEnv(selectedWorkspaceDir);
  stripTaskThreadEnv(process.env);
  initSentryOnce(`code@${VERSION}`);

  // License check — the worker is unattended automation, so it always
  // requires an automation entitlement.
  const supabaseConfig = loadSupabaseConfig(workspaceCodeStateDir(selectedWorkspaceDir));
  // The daemon reads the workspace session, so point at the workspace sign-in.
  const { workerLoginCommandFor } = await import("../account/worker-pilot");
  const loginCommand = workerLoginCommandFor(
    workspacePath ? resolve(workspacePath) : workspaceConfigPath(selectedWorkspaceDir),
  );
  const licenseResult = await checkLicenseWaitingForSignInServer(() =>
    checkLicense({
      productKey: "devintern/code",
      supabaseConfig,
      requireAutomation: true,
      allowTrial: true,
      allowPublicRepos: true,
      loginCommand,
    }),
  );
  if (!licenseResult.valid) {
    await exitOnLicenseDenial(licenseResult, loginCommand);
  }
  await enforceLicenseOrExit(licenseResult);
  setLicenseScope(licenseResult.scope);
  if (licenseResult.source === "trial") {
    process.env.DEVINTERN_WORKER_TRIAL = "1";
  }

  const { runWorkspaceWorker } = await import("../workspace/workspace-worker");
  // Sweep once the daemon is under way: on a host with thousands of stale dirs
  // the synchronous removal would otherwise hold up startup. Only dirs older
  // than a day are touched, so it cannot race the runs the daemon starts.
  setImmediate(pruneStaleTempDirs);
  try {
    await startWorkspaceDaemon(runWorkspaceWorker, {
      workspacePath,
      verbose,
      supabaseConfig,
      loginCommand,
      startupResult: licenseResult,
    });
  } catch (error) {
    await exitOnStartupError(error, loginCommand);
  }
}

/** Print a failed license check with its fix, then exit (permanently when a restart cannot help). */
async function exitOnLicenseDenial(
  result: Awaited<ReturnType<typeof checkLicense>>,
  loginCommand: string,
): Promise<never> {
  try {
    requireLicense(result);
  } catch {
    // requireLicense printed the reason.
  }
  await flushAnalytics();
  if (!isPermanentLicenseDenial(result)) process.exit(1);
  exitWorkerStartupPermanently(licenseFixHint(result, loginCommand));
}

/** What to run after a permanent license failure, worded for a service. */
function licenseFixHint(result: { signInRequired?: boolean }, loginCommand: string): string {
  // The license message above already names the sign-in; repeat only the command.
  const fix = result.signInRequired
    ? `Sign in with \`${loginCommand}\`, or set LICENSE_KEY in the workspace .env`
    : "Set LICENSE_KEY in the workspace .env (https://devintern.com/pricing)";
  return [
    `   The worker will not retry until this is fixed. ${fix},`,
    "   then start it again: devintern worker service restart (or `devintern worker`).",
  ].join("\n");
}

/**
 * Remove `devintern-*` temp dirs abandoned by killed runs, so they cannot pile
 * up until tmpfs runs out of inodes. Silent on a clean host.
 */
function pruneStaleTempDirs(): void {
  const { removed, failed } = sweepStaleDevinternTempDirs();
  const dirs = (count: number) =>
    `${count} stale DevIntern temp ${count === 1 ? "directory" : "directories"}`;
  if (removed.length > 0) console.log(`🧹 Removed ${dirs(removed.length)}.`);
  if (failed.length > 0) console.warn(`⚠️  Could not remove ${dirs(failed.length)}.`);
}

/** Report an error thrown while the daemon was starting and exit. */
async function exitOnStartupError(error: unknown, loginCommand: string): Promise<never> {
  const { LicenseCheckError } = await import("@devintern/license-check");
  const { WorkspaceConfigError } = await import("../workspace/config");
  const message = error instanceof Error ? error.message : String(error);
  await flushAnalytics();
  if (error instanceof LicenseCheckError) {
    // requireLicense already printed the reason.
    if (isPermanentLicenseDenial({ valid: false, message, retryable: error.retryable })) {
      exitWorkerStartupPermanently(licenseFixHint({}, loginCommand));
    }
    process.exit(1);
  }
  console.error(`❌ The worker could not start: ${message}`);
  if (error instanceof WorkspaceConfigError || /^Invalid .*workspace\.toml/.test(message)) {
    exitWorkerStartupPermanently(
      "   Fix workspace.toml (`devintern worker doctor` shows every problem), then start the worker again.",
    );
  }
  process.exit(1);
}

/** Run the workspace daemon with the license-aware trial activation and access checks. */
async function startWorkspaceDaemon(
  runWorkspaceWorker: typeof import("../workspace/workspace-worker").runWorkspaceWorker,
  options: {
    workspacePath: string | undefined;
    verbose: boolean;
    supabaseConfig: ReturnType<typeof loadSupabaseConfig>;
    loginCommand: string;
    startupResult: Awaited<ReturnType<typeof checkLicense>>;
  },
): Promise<void> {
  const { workspacePath, verbose, supabaseConfig, loginCommand } = options;
  let startupAccess = options.startupResult;
  await runWorkspaceWorker({
    workspacePath,
    verbose,
    cliVersion: VERSION,
    startupAccess: () => startupAccess,
    beforeAcquirersStart: options.startupResult.trialAvailable
      ? async () => {
          const activated = await activateWorkerTrial({
            productKey: "devintern/code",
            supabaseConfig,
            loginCommand,
          });
          requireLicense(activated);
          startupAccess = activated;
        }
      : undefined,
    accessCheck: async () => {
      let access = await checkLicense({
        productKey: "devintern/code",
        supabaseConfig,
        requireAutomation: true,
        allowTrial: true,
        allowPublicRepos: true,
        loginCommand,
      });
      if (access.trialAvailable) {
        access = await activateWorkerTrial({
          productKey: "devintern/code",
          supabaseConfig,
          loginCommand,
        });
      }
      if (access.source === "trial") process.env.DEVINTERN_WORKER_TRIAL = "1";
      else delete process.env.DEVINTERN_WORKER_TRIAL;
      // A denial keeps the last scope for the runs still in flight.
      if (access.valid) setLicenseScope(access.scope);
      return access;
    },
  });
}

/**
 * `devintern worker restart --when-idle` — restart the running worker without
 * interrupting jobs. Never starts a worker.
 */
async function runWorkerRestartSubcommand(args: string[]): Promise<never> {
  const { runWorkerRestartCommand } = await import("./restart-command");
  const exitCode = await runWorkerRestartCommand(args);
  await flushAnalytics();
  return exitAfterFlush(exitCode);
}

/** `devintern worker report` — what was delivered in one repository, as Markdown. */
async function runWorkerReportSubcommand(args: string[]): Promise<never> {
  // stdout carries only the document; route library chatter to stderr.
  redirectConsoleToStderr(["log", "info", "debug"]);
  const { runWorkerReport } = await import("./report-command");
  return exitAfterFlush(await runWorkerReport(args));
}

/**
 * The read-only dashboard commands, and the `plans` and `advise` subcommands
 * that change state or wait on a plan.
 */
async function runWorkerDashboardSubcommand(subcommand: string, args: string[]): Promise<never> {
  if (subcommand === "advise") {
    const advise = await import("./advise-command");
    const [action, ...actionArgs] = args;
    if (advise.isAdviseAction(action)) {
      return exitAfterFlush(advise.runWorkerAdviseAction(action, actionArgs));
    }
  }
  let readArgs = args;
  if (subcommand === "plans") {
    const plans = await import("./plans-command");
    const route = plans.routePlansArgs(args);
    if (route.kind === "unknown") {
      return exitAfterFlush(plans.reportUnknownPlanAction(route.name, route.args));
    }
    if (route.kind === "action") {
      if (route.args.includes("--json")) {
        // stdout carries only the JSON object; route library chatter to stderr.
        redirectConsoleToStderr(["log", "info", "debug"]);
      }
      return exitAfterFlush(await plans.runWorkerPlanAction(route.name, route.args));
    }
    readArgs = route.args;
  }
  const { isWorkerReadCommand, runWorkerReadCommand } = await import("./dashboard-read-cli");
  // `WORKER_READ_SUBCOMMANDS` mirrors `WORKER_READ_COMMANDS`, so this always holds.
  if (!isWorkerReadCommand(subcommand)) throw new Error(`Unknown worker command: ${subcommand}`);
  return exitAfterFlush(runWorkerReadCommand(subcommand, readArgs));
}

/**
 * Dispatch `devintern worker <subcommand>`.
 *
 * Each subcommand owns its argument parsing and exits on completion; the
 * no-subcommand path configures and runs the long-lived workspace daemon.
 */
export async function runWorkerCli(args: string[]): Promise<void> {
  const [subcommand] = args;
  const rest = args.slice(1);
  if (subcommand === "connect") return runWorkerConnectSubcommand(rest);
  if (subcommand === "scaffold") return runWorkerScaffoldSubcommand(rest);
  if (subcommand === "add-repo") return runWorkerAddRepoSubcommand(rest);
  if (subcommand === "add") return runWorkerAddSubcommand(rest);
  if (subcommand === "cancel") return runWorkerCancelSubcommand(rest);
  if (subcommand === "task") return runWorkerTaskSubcommand(rest);
  if (subcommand === "wait") return runWorkerWaitSubcommand(rest);
  if (subcommand === "harness") return runWorkerHarnessSubcommand(rest);
  if (subcommand === "run-now") return runWorkerRunNowSubcommand(rest);
  if (subcommand === "restart") return runWorkerRestartSubcommand(rest);
  if (subcommand === "report") return runWorkerReportSubcommand(rest);
  if (subcommand === "init") return runWorkerInitSubcommand(rest);
  if (subcommand === "login") return runWorkerLoginSubcommand(rest);
  if (subcommand === "doctor") return runWorkerDoctorSubcommand(rest);
  if (subcommand === "proposals") {
    const { runWorkerProposals } = await import("../proposals/cli");
    return exitAfterFlush(await runWorkerProposals(rest));
  }
  if (subcommand === "access") {
    const { runWorkerAccess } = await import("../observability/dashboard-access-cli");
    return exitAfterFlush(runWorkerAccess(rest));
  }
  if (subcommand === "service") {
    const { runWorkerServiceCommand } = await import("./service-command");
    return exitAfterFlush(await runWorkerServiceCommand(rest));
  }
  if (subcommand && WORKER_READ_SUBCOMMANDS.has(subcommand)) {
    return runWorkerDashboardSubcommand(subcommand, rest);
  }
  return runWorkerDaemon(args);
}
