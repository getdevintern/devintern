/**
 * `devintern worker connect sentry`. The DevIntern integration is the default
 * when the relay offers it; `--token`, `--env-file`, a self-hosted
 * `--sentry-url`, or `SENTRY_AUTH_TOKEN` in the environment select the auth
 * token flow, which is also the fallback for relays without the integration.
 */

import { createDefaultSupabaseAuthConfig, requireAuthenticatedUser } from "@devintern/auth";

import { OTHER_LOGIN_METHODS, shellQuote } from "../account/worker-pilot";
import { resolveWizardPrompts } from "../cli/prompt-session";
import { Utils } from "../utils";
import { isSentryCloudUrl } from "../observability/sentry-auth";
import {
  SENTRY_INTEGRATION_UNAVAILABLE,
  SENTRY_INTEGRATION_UNAVAILABLE_CODE,
  sentryIntegrationSupport,
} from "../relay/sentry-integration-availability";
import { authSessionPath, resolveRelayUrl } from "../relay/state";
import type { WorkspaceConfig } from "../workspace/config";
import type { ParsedConnectArgs, WorkerConnectCommandDeps } from "./worker-connect";
import type { ConnectNextStep, ConnectTargetJson } from "./worker-connect-json";
import { logSentryMonitors, runSentryIntegrationSetup } from "./worker-sentry-integration";
import type { SentryIntegrationResult } from "./worker-sentry-integration";
import { runNonInteractiveSentrySetup, splitProjectSlugs } from "./worker-sentry-noninteractive";
import { runWorkerSentrySetup } from "./worker-sentry-setup";

const SENTRY_NO_TERMINAL_MESSAGE =
  "'devintern worker connect sentry' is interactive; run it in a terminal, or pass " +
  "--org <slug> --project <slug> [--repo <name>] [--sentry-url <url>] " +
  "with SENTRY_AUTH_TOKEN in the environment or --env-file <path> (mode 0600). Add --json " +
  "for machine-readable output. To install the Sentry integration instead, pass --no-wait, " +
  "then --status.";

export interface SentryConnectContext {
  config: WorkspaceConfig;
  workspaceDir: string;
  parsed: ParsedConnectArgs;
  deps: WorkerConnectCommandDeps;
  /** ` --workspace <path>` for follow-up commands, empty for the default workspace. */
  workspaceSuffix: string;
}

/** Repository for a Sentry project: `--repo`, else the checkout in `cwd` when it matches one. */
async function resolveSentryRepo({
  config,
  parsed,
  deps,
}: SentryConnectContext): Promise<string | undefined> {
  if (parsed.repo || config.repos.length <= 1) return parsed.repo;
  const remote = await Utils.executeGitCommand(["remote", "get-url", "origin"], {
    cwd: deps.cwd ?? process.cwd(),
  });
  return remote.success
    ? config.repos.find((repo) => repo.remote === remote.output.trim())?.name
    : undefined;
}

/** Whether the auth-token flow should run without prompts. */
function tokenFlowRunsNonInteractively(parsed: ParsedConnectArgs): boolean {
  return (
    parsed.nonInteractive ||
    parsed.json ||
    parsed.organization !== undefined ||
    parsed.projects.length > 0 ||
    parsed.sentryUrl !== undefined ||
    parsed.query !== undefined ||
    parsed.envFile !== undefined ||
    parsed.yes
  );
}

function fail(context: SentryConnectContext, code: string, error: string, missing?: string[]) {
  console.error(`❌ ${error}`);
  context.deps.sink?.docs.push({
    target: "sentry",
    result: "failure",
    code,
    error,
    ...(missing ? { missing } : {}),
  });
  return 1;
}

/** Add or validate Sentry error-monitor projects with an auth token, prompting or from flags. */
async function connectWithToken(context: SentryConnectContext): Promise<number> {
  const { workspaceDir, parsed, deps } = context;
  if (!tokenFlowRunsNonInteractively(parsed)) {
    if (!deps.prompt && !process.stdin.isTTY) {
      return fail(context, "no_terminal", SENTRY_NO_TERMINAL_MESSAGE);
    }
    const result = await runWorkerSentrySetup({
      workspaceDir,
      repoName: await resolveSentryRepo(context),
      prompt: deps.prompt,
      validateSentry: deps.validateSentry,
    });
    return result.ok ? 0 : 1;
  }

  const result = await runNonInteractiveSentrySetup({
    workspaceDir,
    repoName: await resolveSentryRepo(context),
    flags: {
      organization: parsed.organization,
      projects: splitProjectSlugs(parsed.projects),
      baseUrl: parsed.sentryUrl,
      query: parsed.query,
      envFile: parsed.envFile,
      yes: parsed.yes,
    },
    cwd: deps.cwd ?? process.cwd(),
    env: deps.env ?? process.env,
    validateSentry: deps.validateSentry,
  });
  if (!result.ok) return fail(context, result.code, result.error, result.missing);
  for (const monitor of result.monitors) {
    console.log(
      `✅ Sentry ${monitor.organization}/${monitor.project}: monitor "${monitor.id}" ${monitor.action} ` +
        `(${monitor.unresolvedIssues} unresolved issue(s) currently match).`,
    );
  }
  for (const warning of result.warnings) console.log(`⚠️  ${warning}`);
  deps.sink?.docs.push({
    target: "sentry",
    result: "connected",
    credential: { kind: "api-token" },
    monitors: result.monitors,
    ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
  });
  return 0;
}

/** The connect command with the selection this run was given, plus `extra` flags. */
function followUpCommand(context: SentryConnectContext, extra: string): string {
  const { parsed } = context;
  const flag = (name: string, value: string | undefined) =>
    value === undefined ? "" : ` ${name} ${shellQuote(value)}`;
  const projects = splitProjectSlugs(parsed.projects).join(",");
  return (
    `devintern worker connect sentry${extra}` +
    flag("--org", parsed.organization) +
    flag("--project", projects || undefined) +
    flag("--repo", parsed.repo) +
    flag("--query", parsed.query) +
    flag("--sentry-url", parsed.sentryUrl) +
    (parsed.json ? " --json" : "") +
    context.workspaceSuffix
  );
}

function authorizeDocument(
  context: SentryConnectContext,
  { installUrl, expiresAt, checked }: Extract<SentryIntegrationResult, { status: "authorize" }>,
): ConnectTargetJson {
  const command = followUpCommand(context, " --status");
  console.log(
    checked
      ? "⏳ Still waiting for the Sentry integration to be approved:"
      : "Install the DevIntern integration in Sentry, then confirm on the DevIntern page:",
  );
  console.log(`   ${installUrl}`);
  console.log(`Then finish with: ${command}`);
  return {
    target: "sentry",
    result: checked ? "pending" : "action_required",
    authorization: {
      state: "pending",
      authorizeUrl: installUrl,
      expiresAt: new Date(expiresAt).toISOString(),
    },
    nextSteps: [
      {
        id: "sentry_authorize",
        message:
          "A person opens the url, installs the DevIntern integration in Sentry, then confirms " +
          "on the DevIntern page. Then run the command to finish",
        command,
        url: installUrl,
      },
    ],
  };
}

function projectChoiceDocument(
  context: SentryConnectContext,
  organization: string,
  projects: string[],
): ConnectTargetJson {
  const error = `Sentry is authorized for "${organization}"; choose the projects to watch with --project.`;
  console.error(`❌ ${error}`);
  // A command must run as written, so an unresolved repository is part of the choice.
  const names = context.config.repos.map((repo) => repo.name);
  const repos = context.parsed.repo || names.length <= 1 ? [context.parsed.repo] : names;
  const nextSteps: ConnectNextStep[] = projects.flatMap((project) =>
    repos.map((repo) => ({
      id: "sentry_project",
      message:
        `Watch ${organization}/${project}${repo ? ` for repository ${repo}` : ""}; ` +
        "the authorization is saved, so no new install is needed",
      command: followUpCommand(
        { ...context, parsed: { ...context.parsed, organization, projects: [project], repo } },
        "",
      ),
    })),
  );
  console.log(`Projects: ${projects.join(", ")}`);
  return {
    target: "sentry",
    result: "action_required",
    code: "sentry_project_required",
    error,
    nextSteps,
  };
}

/** Print what the integration setup did and record its `--json` document. */
function report(
  context: SentryConnectContext,
  result: Exclude<SentryIntegrationResult, { status: "use_token" }>,
): number {
  const docs = context.deps.sink?.docs;
  switch (result.status) {
    case "connected":
      logSentryMonitors(result, console.log);
      docs?.push({
        target: "sentry",
        result: "connected",
        credential: { kind: "oauth" },
        monitors: result.monitors,
        ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
      });
      return 0;
    case "authorize":
      docs?.push(authorizeDocument(context, result));
      return result.checked ? 0 : 2;
    case "project_required":
      docs?.push(projectChoiceDocument(context, result.organization, result.projects));
      return 2;
    case "not_signed_in": {
      const command = `devintern worker login${context.workspaceSuffix} github --no-wait --json`;
      console.error(
        `❌ The Sentry integration needs your DevIntern sign-in: ${result.error}\n` +
          `   Run \`devintern worker login${context.workspaceSuffix}\`, or use an auth token with --token.`,
      );
      docs?.push({
        target: "sentry",
        result: "action_required",
        code: "not_signed_in",
        error: result.error,
        nextSteps: [
          {
            id: "sign-in",
            message: `Sign in first, then run connect again. Other methods: ${OTHER_LOGIN_METHODS}`,
            command,
          },
        ],
      });
      return 2;
    }
    case "failed":
      return fail(context, result.code, result.error, result.missing);
  }
}

/** The DevIntern session token for the relay, rejecting when nobody is signed in. */
function accessTokenGetter(context: SentryConnectContext): () => Promise<string> {
  return (
    context.deps.getAccessToken ??
    (async () => {
      const config = createDefaultSupabaseAuthConfig(authSessionPath(context.workspaceDir));
      return (await requireAuthenticatedUser(config, "devintern worker login")).accessToken;
    })
  );
}

async function connectWithIntegration(
  context: SentryConnectContext,
  relayUrl: string,
  integrationOnly: boolean,
): Promise<number> {
  const { workspaceDir, parsed, deps } = context;
  const canPrompt =
    !parsed.json &&
    !parsed.nonInteractive &&
    !parsed.noWait &&
    !parsed.status &&
    Boolean(deps.prompt || process.stdin.isTTY);
  const session = canPrompt ? await resolveWizardPrompts({ prompt: deps.prompt }) : undefined;
  const repo = await resolveSentryRepo(context);
  let result: SentryIntegrationResult;
  try {
    result = await runSentryIntegrationSetup({
      workspaceDir,
      relayUrl,
      getAccessToken: accessTokenGetter(context),
      prompt: session?.prompt,
      log: console.log,
      repoName: repo,
      organization: parsed.organization,
      projects: splitProjectSlugs(parsed.projects),
      query: parsed.query,
      baseUrl: parsed.sentryUrl,
      claim: parsed.claim,
      noWait: parsed.noWait,
      resume: parsed.status,
      takeover: parsed.takeover,
      fetchImpl: deps.fetchImpl,
      validateSentry: deps.validateSentry,
      openUrl: deps.openUrl,
    });
  } finally {
    session?.close();
  }
  if (result.status === "use_token") return connectWithToken(context);
  // The relay allows the integration to some accounts only: a plain run falls back to a token.
  if (
    result.status === "failed" &&
    result.code === SENTRY_INTEGRATION_UNAVAILABLE_CODE &&
    !integrationOnly
  ) {
    console.log(`   ${result.error}`);
    return connectWithToken(context);
  }
  // Follow-up commands keep a repository inferred from the checkout they ran in.
  return report({ ...context, parsed: { ...parsed, repo } }, result);
}

/** The relay has no integration (or did not say): flags that need it fail, else use a token. */
async function connectWithoutIntegration(
  context: SentryConnectContext,
  support: "no" | "unknown",
  integrationOnly: boolean,
): Promise<number> {
  const unavailable =
    support === "no"
      ? SENTRY_INTEGRATION_UNAVAILABLE
      : "Could not ask the relay about the Sentry integration";
  if (integrationOnly) {
    return fail(
      context,
      support === "no" ? "sentry_integration_unavailable" : "sentry_integration_unknown",
      `${unavailable}. Use an auth token with --token instead.`,
    );
  }
  console.log(`   ${unavailable}, so use an auth token.`);
  return connectWithToken(context);
}

/** Add Sentry error-monitor projects through the integration or with an auth token. */
export async function runSentryConnectTarget(context: SentryConnectContext): Promise<number> {
  const { parsed, deps } = context;
  const integrationOnly =
    parsed.claim !== undefined || parsed.noWait || parsed.status || parsed.takeover;
  const wantsToken =
    parsed.token || parsed.envFile !== undefined || !isSentryCloudUrl(parsed.sentryUrl);
  const envToken = Boolean((deps.env ?? process.env).SENTRY_AUTH_TOKEN?.trim());
  const unknownRepo = parsed.repo && !context.config.repos.some((r) => r.name === parsed.repo);
  // The token flow reports a mistyped --repo before any question or relay request
  // (the integration flags check it themselves).
  if (wantsToken || ((envToken || unknownRepo) && !integrationOnly)) {
    return connectWithToken(context);
  }
  // A plain run without a terminal can neither prompt nor was told what to do.
  if (
    !integrationOnly &&
    !tokenFlowRunsNonInteractively(parsed) &&
    !deps.prompt &&
    !process.stdin.isTTY
  ) {
    return fail(context, "no_terminal", SENTRY_NO_TERMINAL_MESSAGE);
  }

  const relayUrl = deps.relayUrl ?? resolveRelayUrl();
  const integration = await sentryIntegrationSupport(
    relayUrl,
    deps.fetchImpl,
    accessTokenGetter(context),
  );
  return integration === "yes"
    ? connectWithIntegration(context, relayUrl, integrationOnly)
    : connectWithoutIntegration(context, integration, integrationOnly);
}
