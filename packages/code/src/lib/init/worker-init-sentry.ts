/**
 * The wizard's optional Sentry step: the DevIntern integration first when the
 * relay offers it, with an auth token as the alternative.
 */

import { createDefaultSupabaseAuthConfig, requireAuthenticatedUser } from "@devintern/auth";

import {
  SENTRY_INTEGRATION_UNAVAILABLE_CODE,
  sentryIntegrationSupport,
} from "../relay/sentry-integration-availability";
import { resolveRelayUrl } from "../relay/state";
import { parseEnvFile } from "../workspace/env";
import { workspaceEnvPath } from "../workspace/paths";
import { workerAuthSessionPath } from "./worker-init-activation";
import { ensureSignedIn } from "./worker-init-linear";
import type { PromptRun } from "./worker-init-run";
import { logSentryMonitors, runSentryIntegrationSetup } from "./worker-sentry-integration";
import { runWorkerSentrySetup } from "./worker-sentry-setup";

const LATER = "   Connect it later with `devintern worker connect sentry`.";

/** Ask how to connect: true for the integration, false for an auth token. */
async function choosesIntegration(run: PromptRun): Promise<boolean> {
  run.log("\n   How should DevIntern connect to Sentry?");
  run.log("   1. Install the DevIntern integration (recommended; sentry.io)");
  run.log("   2. Use an auth token (also for self-hosted Sentry)");
  return (await run.prompt("Enter 1 or 2 [1]: ")).trim() !== "2";
}

/** Connect Sentry for the workspace being set up. */
export async function runWizardSentrySetup(run: PromptRun): Promise<void> {
  const { workspaceDir } = run;
  const tokenSetup = async () => {
    await runWorkerSentrySetup({
      workspaceDir,
      repoName: run.repoName,
      prompt: run.prompt,
      promptSecret: run.promptSecret,
      log: run.log,
      validateSentry: run.deps.validateSentry,
    });
  };
  const env = { ...parseEnvFile(workspaceEnvPath(workspaceDir)), ...process.env };
  // An explicit token wins over the integration, so there is nothing to offer.
  if (run.deps.noRelay || env.SENTRY_AUTH_TOKEN?.trim()) return tokenSetup();
  const relayUrl = resolveRelayUrl(env);
  const overrides = run.deps.sentryIntegration;
  const sessionToken = async () => {
    const config = createDefaultSupabaseAuthConfig(
      workerAuthSessionPath(run.projectRoot, workspaceDir),
    );
    return (await requireAuthenticatedUser(config, "devintern worker login")).accessToken;
  };
  const integration = await sentryIntegrationSupport(
    relayUrl,
    overrides?.fetchImpl,
    overrides?.getAccessToken ?? sessionToken,
  );
  if (integration !== "yes" || !(await choosesIntegration(run))) return tokenSetup();
  if ((await ensureSignedIn(run, workspaceDir, "Sentry")) !== "signed_in") {
    run.log("⚠️  Sentry setup skipped: the integration needs your sign-in.");
    run.log(LATER);
    return;
  }
  const result = await runSentryIntegrationSetup({
    workspaceDir,
    relayUrl,
    getAccessToken: sessionToken,
    ...overrides,
    prompt: run.prompt,
    log: run.log,
    repoName: run.repoName,
    projects: [],
    validateSentry: run.deps.validateSentry,
  });
  if (result.status === "use_token") return tokenSetup();
  if (result.status === "failed" && result.code === SENTRY_INTEGRATION_UNAVAILABLE_CODE) {
    run.log(`   ${result.error}`);
    return tokenSetup();
  }
  if (result.status === "connected") return logSentryMonitors(result, run.log);
  run.log(`⚠️  Sentry setup skipped: ${"error" in result ? result.error : "not authorized"}`);
  run.log(LATER);
}
