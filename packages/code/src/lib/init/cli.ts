import { existsSync, mkdirSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join } from "path";
import { detectSandboxProviders } from "@devintern/agent-harness";
import {
  MAX_PROMPT_ATTEMPTS,
  PromptAttemptsExceededError,
  createPromptAttempts,
} from "@devintern/task-trackers";
import { hasHelpArg } from "../cli/help";
import { abandonReasonFor, isPromptAbort, promptAbortReason } from "../cli/prompt-abort";
import {
  flushAnalytics,
  trackSetupAbandoned,
  trackSetupCompleted,
  trackSetupStarted,
} from "../observability/analytics";
import { beginSetupFunnel, endSetupFunnel } from "../observability/setup-funnel";
import { findWorkspaceRepoForCheckout } from "../workspace/manual-run";
import { migrateLegacyCheckout } from "../workspace/migrate-checkout";
import type { ManualWorkspaceRun } from "../workspace/manual-run";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import { registerManualCheckout } from "../workspace/register-checkout";
import { resolveWizardPrompts } from "../cli/prompt-session";
import type { PromptFn } from "../cli/prompt-session";
import { buildEnvExample } from "./scaffold";
import { describeSetupGaps, savedSetupLines, workerSetupGaps } from "./worker-setup-state";
import { isInteractive, runInitUpgrade, runInitWizard } from "./wizard";
import type { InitWizardDeps } from "./wizard";

const INIT_USAGE = [
  "Usage: devintern init [options]",
  "",
  "Set up DevIntern for the repository in the current directory.",
  "In a terminal, init first asks how you want to run tickets: automatically",
  "with a worker (recommended; runs the `devintern worker init` wizard) or by",
  "hand from this terminal (the per-repository setup below).",
  "",
  "For manual runs, a checkout with an origin remote is registered in ~/.devintern/workspace.toml",
  "as a manual-only repo, with its settings in ~/.devintern/env/<repo>.env.",
  "Re-running init in a registered checkout updates that file.",
  "In a terminal this opens the interactive setup wizard; --yes, --no-interactive,",
  "or piped stdin writes the configuration templates without prompts.",
  "",
  "In a worker checkout, re-running init in a terminal continues a worker setup",
  "that stopped partway, or prints a short status when your answers are saved,",
  "including how to start the worker if none is running.",
  "",
  "Options:",
  "  --yes, --no-interactive  Skip prompts and write the config templates",
  "  -h, --help               Display this help message",
].join("\n");

/**
 * Scaffold `.devintern-code/` with env template, settings, and gitignore
 * entries (non-interactive fallback for `init --yes` / piped stdin).
 */
async function initializeProject(cwd: string, log: (message: string) => void): Promise<void> {
  log("🚀 Initializing @getdevintern/code for this project...");

  const registered = await registerManualCheckout(cwd, buildEnvExample());
  if (!registered.ok) {
    console.error(`❌ ${registered.error}`);
    return;
  }
  const envFile = registered.envPath;
  const settingsHint = `Add [trackers] status names to ${join(registered.workspaceDir, "workspace.toml")} (optional)`;
  // Non-interactive setup still counts toward the activation funnel; the
  // wizard records its own started/completed pair when prompts are available.
  trackSetupStarted("init");

  // Surface installed sandbox providers so users know isolation is available.
  try {
    const detections = await detectSandboxProviders();
    const available = detections.filter((d) => d.detection.available);
    if (available.length > 0) {
      const names = available
        .map((d) => `${d.provider.name}${d.detection.version ? ` (${d.detection.version})` : ""}`)
        .join(", ");
      log(`\n🔒 Sandbox providers detected: ${names}`);
      log(`   Set AGENT_SANDBOX=auto in ${envFile} to run agents isolated.`);
    } else {
      log("\n🔓 No sandbox provider detected — agents will run unsandboxed.");
      log("   Run 'devintern sandbox' for install options.");
    }
  } catch {
    // Detection is best-effort; init must not fail because of it.
  }

  log("\n🎉 Project initialized successfully!");
  log("\n📝 Next steps:");
  log(`   1. Edit ${envFile}`);
  log("      - Add your task tracker credentials (Jira, Linear, etc.)");
  log(`   2. ${settingsHint}`);
  log("      - Status names per tracker project, e.g. [trackers.jira.projects.PROJ]");
  log("   3. Run 'devintern <TASK-KEY>' to start working on tasks");

  trackSetupCompleted({ signedIn: "skipped" });
}

/** Injection points for {@link runInit}; production callers pass none. */
export type InitCommandDeps = Omit<InitWizardDeps, "source"> & {
  /** Whether prompts are available; defaults to a TTY check on stdin. */
  interactive?: boolean;
  /**
   * The interactive `worker init` wizard, run when the user chooses a
   * worker; defaults to the `devintern worker init` command body.
   *
   * @returns Process exit code
   */
  runWorkerSetup?: () => Promise<number>;
};

/** How the user wants to run tickets, asked first by an interactive init. */
export type RunMode = "worker" | "manual";

const RUN_MODE_QUESTION = [
  "How do you want to run tickets?",
  "  1) Automatically with a worker (recommended)",
  "  2) By hand from this terminal",
].join("\n");

/**
 * Ask how tickets should run. Enter picks the worker; anything other than
 * 1 or 2 asks again.
 */
export async function promptRunMode(
  prompt: PromptFn,
  log: (message: string) => void,
): Promise<RunMode> {
  log(RUN_MODE_QUESTION);
  const reject = createPromptAttempts("run mode");
  for (;;) {
    const answer = (await prompt("Enter 1 or 2 [1]: ")).trim().toLowerCase();
    if (answer === "" || answer === "1" || answer === "worker") return "worker";
    if (answer === "2" || answer === "manual") return "manual";
    log("Please enter 1 or 2.");
    reject(
      `No valid run mode after ${MAX_PROMPT_ATTEMPTS} attempts; enter 1 for a worker or 2 for manual runs`,
    );
  }
}

/** Run `devintern worker init` interactively (the production default). */
async function defaultRunWorkerSetup(): Promise<number> {
  const { runInteractiveWorkerInit } = await import("../worker/cli");
  return runInteractiveWorkerInit([]);
}

/**
 * Run `devintern init`: the interactive wizard on a TTY (or the upgrade variant
 * when a project `.env` already exists), otherwise the non-interactive scaffold.
 */
export async function runInitCommand(): Promise<never> {
  if (hasHelpArg(process.argv.slice(2))) {
    console.log(INIT_USAGE);
    process.exit(0);
  }
  const code = await runInit();
  await flushAnalytics();
  process.exit(code);
}

/**
 * Body of `devintern init` without the process exit. Closing input at any
 * prompt (Ctrl+D or a closed pipe) stops setup with a one-line message
 * instead of a readline stack trace; files already written stay as they are.
 *
 * @returns Process exit code
 */
export async function runInit(deps: InitCommandDeps = {}): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const log = deps.log ?? console.log;
  const interactive = deps.interactive ?? isInteractive(process.argv, process.stdin);
  // One random id per run groups its funnel events; `worker init` below joins it.
  beginSetupFunnel({ fresh: true });
  try {
    await migrateLegacyCheckout(cwd);
    const registered = await findWorkspaceRepoForCheckout({ cwd });
    if (registered) {
      return await updateRegisteredCheckout(registered, interactive, deps);
    }
    if (interactive) {
      const session = await resolveWizardPrompts(deps);
      let mode: RunMode;
      try {
        mode = await promptRunMode(session.prompt, log);
      } finally {
        // The chosen wizard opens its own prompt session.
        session.close();
      }
      if (mode === "worker") {
        log("");
        return await (deps.runWorkerSetup ?? defaultRunWorkerSetup)();
      }
      await runInitWizard({ ...deps, cwd });
    } else {
      await initializeProject(cwd, log);
    }
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  } catch (error) {
    const abandoned = abandonReasonFor(error);
    // The caller flushes before exiting; this only queues the event.
    if (abandoned) await trackSetupAbandoned(abandoned);
    if (isPromptAbort(error)) {
      log(`\n❌ ${promptAbortReason(error)}; setup stopped. Re-run \`devintern init\`.`);
      return 1;
    }
    if (error instanceof PromptAttemptsExceededError) {
      log(`\n❌ ${error.message}; setup stopped. Re-run \`devintern init\`.`);
      return 1;
    }
    throw error;
  } finally {
    endSetupFunnel();
  }
}

/**
 * Re-run init in a checkout the worker manages. In a terminal an interrupted
 * worker setup continues without another question, and one with every answer
 * saved prints whether a worker is running and where to go next. Without a
 * terminal it only says what is left.
 *
 * @returns Process exit code
 */
async function resumeWorkerCheckout(
  run: ManualWorkspaceRun,
  interactive: boolean,
  deps: InitCommandDeps,
): Promise<number> {
  const log = deps.log ?? console.log;
  const { name } = run.repo;
  const gaps = await workerSetupGaps(run);
  if (!interactive) {
    logWorkspaceSettings(run, log);
    if (gaps.length > 0) {
      log(
        `   Worker setup is not finished. Left: ${describeSetupGaps(gaps)}. ` +
          "Continue in a terminal with `devintern worker init`.",
      );
    }
    return 0;
  }
  if (gaps.length > 0) {
    log(`▶️  Continuing the worker setup for "${name}". Left: ${describeSetupGaps(gaps)}.`);
    return (deps.runWorkerSetup ?? defaultRunWorkerSetup)();
  }
  for (const line of savedSetupLines(name, run.workspaceDir)) log(line);
  return 0;
}

/** Where a registered checkout without its own env file takes its settings from. */
function logWorkspaceSettings(run: ManualWorkspaceRun, log: (message: string) => void): void {
  log(
    `ℹ️  This checkout is registered in ${workspaceConfigPath(run.workspaceDir)} as "${run.repo.name}".`,
  );
  log(
    `   Its settings come from ${workspaceEnvPath(run.workspaceDir)} and [repos.env]; edit those directly.`,
  );
}

/**
 * Re-run init in a checkout already registered in the workspace: update its
 * env file. Repos managed by the worker (no `env_file`) are left to the
 * workspace files, so init never edits the shared `.env` worker repos use.
 *
 * @returns Process exit code
 */
async function updateRegisteredCheckout(
  run: ManualWorkspaceRun,
  interactive: boolean,
  deps: InitCommandDeps,
): Promise<number> {
  const log = deps.log ?? console.log;
  const configPath = workspaceConfigPath(run.workspaceDir);
  if (!run.repo.envFile) {
    if (!run.repo.manualOnly) return resumeWorkerCheckout(run, interactive, deps);
    logWorkspaceSettings(run, log);
    return 0;
  }
  const envPath = isAbsolute(run.repo.envFile)
    ? run.repo.envFile
    : join(run.workspaceDir, run.repo.envFile);
  const workerHint = run.repo.manualOnly
    ? "   To run its tickets automatically instead, run `devintern worker init` here."
    : null;
  if (!interactive) {
    log(`ℹ️  This checkout is registered in ${configPath} as "${run.repo.name}".`);
    log(`   Edit ${envPath} to change its settings.`);
    if (workerHint) log(workerHint);
    return 0;
  }
  if (!existsSync(envPath)) {
    mkdirSync(dirname(envPath), { recursive: true, mode: 0o700 });
    writeFileSync(envPath, "", { mode: 0o600 });
  }
  if (workerHint) {
    log(`ℹ️  This checkout is set up for manual runs as "${run.repo.name}".`);
    log(workerHint);
  }
  await runInitUpgrade({ ...deps, envPath });
  return 0;
}
