/**
 * `devintern worker connect datadog`: add Datadog services as error monitors
 * with an access token, from prompts or, without a terminal, from flags.
 */

import { resolveWizardPrompts } from "../cli/prompt-session";
import type { PromptFn } from "../cli/prompt-session";
import { DATADOG_WINDOW_DAYS } from "../observability/datadog-client";
import { datadogConnectCommand } from "../observability/datadog-credential-check";
import {
  DATADOG_SITES,
  DEFAULT_DATADOG_SITE,
  datadogQueryProblem,
  datadogServiceProblem,
  isDatadogSite,
} from "../observability/datadog-query";
import type { DatadogSite } from "../observability/datadog-query";
import type { DatadogErrorMonitorConfig } from "../workspace/config";
import { findDatadogErrorMonitor } from "../workspace/datadog-monitor";
import type { DatadogMonitorTarget } from "../workspace/datadog-monitor";
import { buildErrorMonitorEnv } from "../workspace/env";
import type { ParsedConnectArgs } from "./worker-connect";
import { failMonitorConnect, resolveMonitorRepo } from "./worker-connect-monitor";
import type { MonitorConnectContext } from "./worker-connect-monitor";
import { setUpDatadogMonitors } from "./worker-datadog-setup";
import type { DatadogSetupResult } from "./worker-datadog-setup";
import { loadMonitorWorkspace, resolveMonitorToken, splitListFlag } from "./worker-token-monitors";

const NO_TERMINAL_MESSAGE =
  "'devintern worker connect datadog' is interactive; run it in a terminal, or pass " +
  "--service <name> [--site <site>] [--repo <name>] [--query <filter>] " +
  "with DATADOG_ACCESS_TOKEN in the environment or --env-file <path> (mode 0600). Add --json " +
  "for machine-readable output.";

function runsNonInteractively(parsed: ParsedConnectArgs): boolean {
  return (
    parsed.nonInteractive ||
    parsed.json ||
    parsed.site !== undefined ||
    parsed.services.length > 0 ||
    parsed.query !== undefined ||
    parsed.envFile !== undefined ||
    parsed.yes
  );
}

/** Ask until `parse` accepts the answer; a rejected one is explained by its error. */
async function askUntilValid<T>(
  prompt: PromptFn,
  question: string,
  parse: (answer: string) => { value: T } | { problem: string },
): Promise<T> {
  for (;;) {
    const parsed = parse((await prompt(question)).trim());
    if ("value" in parsed) return parsed.value;
    console.log(`   ${parsed.problem}`);
  }
}

type DatadogAnswers = Omit<DatadogMonitorTarget, "service"> & { services: string[] };

/** Ask what to watch: site, services, repository, and an optional filter. */
async function askTarget(
  prompt: PromptFn,
  repoNames: string[],
  knownRepo: string | undefined,
): Promise<DatadogAnswers> {
  console.log("   Datadog sites (the address you open Datadog at, without app.):");
  DATADOG_SITES.forEach((site, index) => console.log(`   ${index + 1}. ${site}`));
  const site = await askUntilValid<DatadogSite>(
    prompt,
    `Datadog site, number or name [${DEFAULT_DATADOG_SITE}]: `,
    (answer) => {
      const name = /^\d+$/.test(answer) ? DATADOG_SITES[Number(answer) - 1] : answer.toLowerCase();
      const value = name === "" ? DEFAULT_DATADOG_SITE : name;
      return value !== undefined && isDatadogSite(value)
        ? { value }
        : { problem: "Pick one of the listed sites." };
    },
  );
  const services = await askUntilValid<string[]>(
    prompt,
    "Datadog service, exactly as Datadog shows it (separate several with commas): ",
    (answer) => {
      const names = splitListFlag([answer]);
      const problem =
        names.length === 0
          ? "is required"
          : names.map(datadogServiceProblem).find((found) => found !== undefined);
      return problem ? { problem: `The service ${problem}.` } : { value: names };
    },
  );
  let repo = knownRepo ?? (repoNames.length === 1 ? repoNames[0] : undefined);
  if (!repo) {
    console.log(`   Workspace repositories: ${repoNames.join(", ")}`);
    const subject = services.length > 1 ? "these Datadog services" : "this Datadog service";
    repo = await askUntilValid<string>(prompt, `Repository for ${subject}: `, (answer) =>
      repoNames.includes(answer)
        ? { value: answer }
        : { problem: "Pick one of the workspace repositories." },
    );
  }
  const query = await askUntilValid<string | undefined>(
    prompt,
    "Datadog search filter (optional, e.g. env:production): ",
    (answer) => {
      const problem = datadogQueryProblem(answer);
      return problem ? { problem: `The filter ${problem}.` } : { value: answer || undefined };
    },
  );
  return { site, services, repo, query };
}

/** The access token from the environment, or typed without echo. */
async function askToken(
  promptSecret: PromptFn,
  site: DatadogSite,
  env: Record<string, string | undefined>,
): Promise<string> {
  const existing = env.DATADOG_ACCESS_TOKEN?.trim();
  if (existing) {
    console.log("   Using DATADOG_ACCESS_TOKEN from the existing environment.");
    return existing;
  }
  console.log(
    `   Create a service access token on ${site}: Organization Settings > Service Accounts > ` +
      "select an account > Access Tokens > New Token.",
  );
  console.log("   It needs only the error_tracking_read scope.");
  return (await promptSecret("Datadog access token (input hidden): ")).trim();
}

/**
 * Whether the monitor already gets a token from a saved env layer. One that only
 * this shell exports does not count: a worker started elsewhere never sees it.
 */
function hasSavedToken(
  { config, workspaceDir }: MonitorConnectContext,
  monitor: DatadogErrorMonitorConfig,
): boolean {
  const repo = config.repos.find((entry) => entry.name === monitor.repo);
  const team = config.teams.find((entry) => entry.name === monitor.team);
  if (!repo) return false;
  const env = buildErrorMonitorEnv(monitor, repo, team, workspaceDir, { processEnv: {} });
  return Boolean(env.DATADOG_ACCESS_TOKEN?.trim());
}

/** Say that a monitor was left alone, and how to replace its token. */
function reportConfigured(monitor: DatadogErrorMonitorConfig, workspaceSuffix: string): void {
  console.log(`   Datadog monitor "${monitor.id}" is already configured; it was left alone.`);
  // `--yes` never replaces an inline token.
  if (monitor.env?.DATADOG_ACCESS_TOKEN) {
    console.log(
      "   Its DATADOG_ACCESS_TOKEN is set inline. To replace it, edit the " +
        `[[error_monitors]] entry "${monitor.id}" in workspace.toml.`,
    );
    return;
  }
  const command = datadogConnectCommand(monitor, "--yes", workspaceSuffix);
  console.log(`   To replace its token, set DATADOG_ACCESS_TOKEN and run: ${command}`);
}

/** Print what was set up and record it for `--json`. */
function report(context: MonitorConnectContext, result: DatadogSetupResult): number {
  if (!result.ok) return failMonitorConnect(context, result);
  for (const { service, site, id, action, openIssues, envFile } of result.monitors) {
    console.log(
      `✅ Datadog ${service} on ${site}: monitor "${id}" ${action} ` +
        `(${openIssues} open issue(s) matched in the last ${DATADOG_WINDOW_DAYS} days).`,
    );
    if (envFile) console.log(`🔐 Its token is stored in ${envFile} (mode 0600).`);
  }
  for (const warning of result.warnings) console.log(`⚠️  ${warning}`);
  if (result.monitors.some((monitor) => monitor.action !== "unchanged")) {
    console.log("   Restart a running worker so it polls these monitors.");
  }
  context.deps.sink?.docs.push({
    target: "datadog",
    result: "connected",
    credential: { kind: "api-token" },
    monitors: result.monitors,
    ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
  });
  return 0;
}

async function connectInteractively(context: MonitorConnectContext): Promise<number> {
  const { config, workspaceDir, parsed, deps } = context;
  // A mistyped --repo or a workspace without repositories must not cost the
  // person the other answers. Several repositories are fine: the prompts ask.
  if (parsed.repo || config.repos.length === 0) {
    const workspace = loadMonitorWorkspace(workspaceDir, parsed.repo);
    if ("ok" in workspace) return failMonitorConnect(context, workspace);
  }
  const { prompt, promptSecret, close } = await resolveWizardPrompts({ prompt: deps.prompt });
  try {
    const repoNames = config.repos.map((repo) => repo.name);
    const target = await askTarget(prompt, repoNames, await resolveMonitorRepo(context));
    const pending: string[] = [];
    let refreshes = false;
    for (const service of target.services) {
      const existing = findDatadogErrorMonitor(config, { ...target, service });
      if (existing && hasSavedToken(context, existing)) {
        reportConfigured(existing, context.workspaceSuffix);
        continue;
      }
      pending.push(service);
      refreshes ||= existing !== undefined;
    }
    if (pending.length === 0) return 0;
    if (pending.length < target.services.length) {
      console.log(`   Still to set up: ${pending.join(", ")}.`);
    }
    const token = await askToken(promptSecret, target.site, deps.env ?? process.env);
    return report(
      context,
      await setUpDatadogMonitors({
        workspaceDir,
        repoName: target.repo,
        site: target.site,
        services: pending,
        query: target.query,
        // An existing monitor gets here only when it has no saved token to replace.
        yes: refreshes,
        readToken: () =>
          token
            ? { key: "DATADOG_ACCESS_TOKEN", value: token }
            : { ok: false, code: "missing_token", error: "An access token is required." },
        validateDatadog: deps.validateDatadog,
      }),
    );
  } finally {
    close();
  }
}

/** Add Datadog services as error monitors, prompting or from flags. */
export async function runDatadogConnectTarget(context: MonitorConnectContext): Promise<number> {
  const { workspaceDir, parsed, deps } = context;
  if (!runsNonInteractively(parsed)) {
    if (!deps.prompt && !process.stdin.isTTY) {
      return failMonitorConnect(context, { code: "no_terminal", error: NO_TERMINAL_MESSAGE });
    }
    return connectInteractively(context);
  }
  return report(
    context,
    await setUpDatadogMonitors({
      workspaceDir,
      repoName: await resolveMonitorRepo(context),
      site: parsed.site,
      services: splitListFlag(parsed.services),
      query: parsed.query,
      yes: parsed.yes,
      readToken: () =>
        resolveMonitorToken("DATADOG_ACCESS_TOKEN", {
          envFile: parsed.envFile,
          cwd: deps.cwd ?? process.cwd(),
          env: deps.env ?? process.env,
        }),
      validateDatadog: deps.validateDatadog,
    }),
  );
}
