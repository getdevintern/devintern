/**
 * Host checks for `devintern worker init`: can this machine run the worker at
 * all? The wizard runs them before its first question, so a missing agent CLI
 * or git is reported before the user answers anything. Flags mode has no
 * separate step: its readiness checks include the harness check, and the text
 * report lists host problems first.
 */

import { existsSync } from "fs";

import { getHarness } from "@devintern/agent-harness";
import { createPromptAttempts } from "@devintern/task-trackers";

import { findAgentReuseOffer, saveAgentHarness } from "./agent-reuse";
import type { AgentReuseDeps } from "./agent-reuse";

import type { FunnelReason } from "../observability/analytics";
import { trackFunnelStep, trackWorkerInitFailed } from "../observability/analytics";
import { defaultCheckHarness } from "../observability/harness-readiness";
import type { ReadinessCheck } from "../observability/readiness";
import { installAgentStep } from "../observability/readiness-json";
import { checkServiceManager } from "../worker/service";
import { parseEnvFile } from "../workspace/env";
import { resolveWorkspaceDir, workspaceEnvPath } from "../workspace/paths";
import { askYesNo } from "./worker-init-policy";
import type { HostChecks, HostReport, PromptRun, SetupRun } from "./worker-init-run";

type Env = Record<string, string | undefined>;

/** The `AGENT_HARNESS` id the worker will use (the first of a chain), when it is a known one. */
function configuredHarnessId(env: Env): string {
  const first = env.AGENT_HARNESS?.split(",")[0]?.trim().toLowerCase();
  return first && getHarness(first) ? first : "claude-code";
}

/**
 * Default host checks: the doctor's harness check against the worker's
 * environment (process env plus the workspace `.env` when it exists), git on
 * PATH, and the service manager unless the service step is skipped.
 */
export async function defaultCheckHost(
  options: {
    processEnv?: Env;
    workspaceDir?: string;
    platform?: NodeJS.Platform;
    noService?: boolean;
    which?: (command: string) => string | null;
    agentReuse?: AgentReuseDeps;
    /** See `HarnessSignInContext.loginHidden`; detected when not given. */
    loginHidden?: boolean;
  } = {},
): Promise<HostChecks> {
  const processEnv = options.processEnv ?? process.env;
  const workspaceDir = options.workspaceDir ?? resolveWorkspaceDir();
  const envPath = workspaceEnvPath(workspaceDir);
  const env: Env = { ...processEnv, ...(existsSync(envPath) ? parseEnvFile(envPath) : {}) };
  const which =
    options.which ??
    ((command: string) => Bun.which(command, env.PATH ? { PATH: env.PATH } : undefined));
  const harness = await defaultCheckHarness(env, undefined, {
    deps: options.agentReuse,
    loginHidden: options.loginHidden,
  });
  const platform = options.platform ?? process.platform;
  const checkService = !options.noService && (platform === "linux" || platform === "darwin");
  const agentOffer = findAgentReuseOffer(env, options.agentReuse);
  return {
    harness,
    git: which("git"),
    harnessId: configuredHarnessId(env),
    ...(agentOffer ? { agentOffer } : {}),
    ...(checkService ? { serviceManager: await checkServiceManager({ platform }) } : {}),
    ...(harness.status === "fail"
      ? { installAgent: installAgentStep(env, { which, thenCommand: "devintern worker doctor" }) }
      : {}),
  };
}

/**
 * Another agent is installed and signed in while the default one is not:
 * offer it (Enter accepts) and save the choice to the workspace `.env`. A
 * "no", or a write that fails, leaves the checks as they were.
 *
 * @returns The checks, with the harness row now passing when the offer was accepted
 */
async function offerReadyAgent(run: PromptRun, checks: HostChecks): Promise<HostChecks> {
  const offer = checks.agentOffer;
  const choice = offer?.ready[0];
  if (!offer || !choice) return checks;
  const why = offer.defaultProblem === "missing" ? "is not installed" : "is not signed in";
  run.log(`   Claude Code, the default agent, ${why}.`);
  if (!(await askYesNo(run, `Use ${choice.displayName} (signed in) as the agent? [Y/n]: `, true))) {
    return checks;
  }
  try {
    saveAgentHarness(workspaceEnvPath(run.workspaceDir || resolveWorkspaceDir()), choice.name);
  } catch (error) {
    run.log(`   ⚠️  Could not save AGENT_HARNESS=${choice.name}: ${(error as Error).message}`);
    return checks;
  }
  run.log(`   Saved AGENT_HARNESS=${choice.name} to the workspace .env.`);
  const { installAgent: _install, ...rest } = checks;
  return {
    ...rest,
    harnessId: choice.name,
    harness: {
      id: "harness",
      label: checks.harness.label,
      status: "ok",
      detail: `${choice.name} (signed in)`,
    },
  };
}

/** The `Agent CLI` line of the host step, with how to fix it. */
function logAgentCheck(run: PromptRun, checks: HostChecks): void {
  const { harness, installAgent } = checks;
  if (harness.status === "fail") {
    run.log(`   ❌ Agent CLI: ${harness.detail ?? "not found"}`);
    if (installAgent) {
      run.log(`      ${installAgent.message}`);
      run.log(
        `      ${installAgent.url ? "Instructions" : "Install it with"}: ${installAgent.command}`,
      );
    } else if (harness.hint) {
      run.log(`      ${harness.hint}`);
    }
    return;
  }
  const mark = harness.status === "ok" ? "✅" : harness.status === "action" ? "❌" : "⚠️ ";
  run.log(`   ${mark} Agent CLI: ${harness.detail ?? "found"}`);
  if (harness.status !== "ok" && harness.hint) run.log(`      ${harness.hint}`);
}

/**
 * The agent is installed but signed out: let the user sign it in elsewhere and
 * check again, or skip. Any other result asks nothing.
 *
 * @returns The checks as of the last probe
 */
async function waitForAgentSignIn(run: PromptRun, checks: HostChecks): Promise<HostChecks> {
  const reject = createPromptAttempts("sign-in answer");
  let current = checks;
  while (current.harness.status === "action" && run.deps.checkHost) {
    const name = current.harness.signedOut?.displayName ?? "the agent";
    const answer = (
      await run.prompt(
        `Sign in to ${name} in another terminal, then press Enter to check again (s to continue without it): `,
      )
    )
      .trim()
      .toLowerCase();
    if (answer === "s") break;
    if (answer) {
      run.log("   Press Enter to check again, or enter s.");
      reject("No valid answer; press Enter to check again, or enter s.");
      continue;
    }
    try {
      const next = await run.deps.checkHost();
      // An agent accepted earlier in this step is saved, so the new checks see it.
      current = { ...current, harness: next.harness, installAgent: next.installAgent };
    } catch (error) {
      run.log(`   ⚠️  Could not check again: ${(error as Error).message}`);
      continue;
    }
    logAgentCheck(run, current);
  }
  return current;
}

/**
 * Wizard step before the tracker: report the host checks and, when the agent
 * CLI or git is missing, offer to continue anyway or stop. Runs only when the
 * caller supplies `checkHost` (the CLI does); flags mode reports the same
 * harness check with its readiness checks instead.
 */
export async function hostStep(run: SetupRun): Promise<boolean> {
  if (run.input === "flags" || !run.deps.checkHost) return true;
  let checks: HostChecks;
  try {
    checks = await run.deps.checkHost();
  } catch (error) {
    run.log(`\n⚠️  Could not check this host: ${(error as Error).message}`);
    return true;
  }
  run.log("\n🔎 This host");
  checks = await offerReadyAgent(run, checks);
  const { git, serviceManager } = checks;
  logAgentCheck(run, checks);
  if (git) {
    run.log(`   ✅ git: ${git}`);
  } else {
    run.log(
      "   ❌ git: not found on PATH. The worker clones and pushes with git; install it first.",
    );
  }
  if (serviceManager) {
    run.log(
      serviceManager.available
        ? "   ✅ Background service: available"
        : `   ℹ️  Background service: not available here (${serviceManager.reason}); run \`devintern worker\` in a terminal instead.`,
    );
  }
  checks = await waitForAgentSignIn(run, checks);
  const harnessFailed = checks.harness.status === "fail";
  const signedOut = checks.harness.status === "action";
  run.host = { checks, harnessReported: harnessFailed || signedOut };
  void trackFunnelStep("host_checked", hostFunnelProps(checks));

  if (!harnessFailed && git) return true;
  const missing = [harnessFailed ? "the agent CLI" : "", git ? "" : "git"]
    .filter(Boolean)
    .join(" and ");
  if (
    await askYesNo(
      run,
      `Continue setup without ${missing}? The worker cannot run tasks until it is installed. [Y/n]: `,
      true,
    )
  ) {
    return true;
  }
  run.log(`   Setup stopped. Install ${missing}, then run \`devintern worker init\` again.`);
  trackWorkerInitFailed("host_check_declined");
  return false;
}

/**
 * What the host step reports to the setup funnel: pass/fail, the first
 * problem as a code (agent missing or signed out, git missing, then the
 * informational service manager), and the per-check statuses.
 */
function hostFunnelProps(checks: HostChecks) {
  const agentMissing = checks.harness.status === "fail";
  const agentSignedOut = checks.harness.status === "action";
  const reason: FunnelReason | undefined = agentMissing
    ? "agent_missing"
    : agentSignedOut
      ? "agent_not_signed_in"
      : !checks.git
        ? "git_missing"
        : checks.serviceManager && !checks.serviceManager.available
          ? "service_manager_unavailable"
          : undefined;
  return {
    result:
      agentMissing || agentSignedOut || !checks.git ? ("failed" as const) : ("passed" as const),
    ...(reason ? { reason } : {}),
    ...(checks.harnessId ? { harness: checks.harnessId } : {}),
    checks: {
      check_agent: agentMissing ? "fail" : agentSignedOut ? "warn" : "ok",
      check_git: checks.git ? "ok" : "fail",
      ...(checks.serviceManager
        ? { check_service: checks.serviceManager.available ? "ok" : "unavailable" }
        : {}),
    },
  };
}

/**
 * The readiness rows as the wizard shows them after the host step: a harness
 * problem it already reported keeps its row and status, but not its hint.
 */
export function withoutRepeatedHostFailures(
  checks: ReadinessCheck[],
  host: HostReport | undefined,
): ReadinessCheck[] {
  if (!host?.harnessReported) return checks;
  return checks.map((check) => {
    if (check.id !== "harness" || (check.status !== "fail" && check.status !== "action")) {
      return check;
    }
    const still = check.status === "fail" ? "still missing" : "still not signed in";
    return { ...check, detail: `${still} (see the host check at the start)`, hint: undefined };
  });
}
