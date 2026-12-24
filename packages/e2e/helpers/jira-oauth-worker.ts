/**
 * A worker whose only Jira credential is an OAuth connection, fully offline:
 * {@link FakeAtlassian} plays the gateway and the relay's Jira OAuth actions,
 * {@link FakeSupabaseAuth} the DevIntern sign-in the relay calls need, and a
 * refusing recording proxy catches anything that would leave the machine.
 */

import { expect } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FakeAtlassian } from "../providers/fake-atlassian";
import { FakeJiraTracker } from "../providers/fake-jira";
import { FakeSupabaseAuth, fakeAccessToken } from "../providers/fake-supabase-auth";
import { FakeRelay } from "./fake-relay";
import { statusesFor } from "./offline-jira";
import { checkedCommand } from "./process";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { buildTrackerSettings } from "./tracker-scenario";
import { WorkerFixture } from "./worker";

const SUPABASE_PRELOAD = resolve(import.meta.dir, "supabase-redirect-preload.cjs");
const ATLASSIAN_PRELOAD = resolve(import.meta.dir, "atlassian-redirect-preload.cjs");
const FAST_AUTH_BACKOFF_PRELOAD = resolve(import.meta.dir, "fast-auth-backoff-preload.cjs");

/** The stored connection fields these tests read or seed. */
interface StoredJiraCredential {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  needsReauth?: boolean;
  webhook?: { ids: number[]; projectKeys: string[]; url: string; expiresAt: number };
  webhookError?: { message: string; at: number };
}

export interface JiraOAuthWorker {
  /** Matched by the worker's `task_query`. */
  marker: string;
  jira: FakeJiraTracker;
  atlassian: FakeAtlassian;
  relay: FakeRelay;
  proxy: RecordingProxy;
  daemon: WorkerFixture;
  auth: FakeSupabaseAuth;
  /**
   * With `expiredSession`: bring the sign-in server back and arm the one
   * session refresh, after which the relay accepts the new access token.
   */
  restoreSignIn(): void;
  /** Write `credentials/<file>`; defaults to a fresh token the fake accepts. */
  seedCredential(fields?: Partial<StoredJiraCredential>, file?: string): StoredJiraCredential;
  readCredential(file?: string): StoredJiraCredential;
  /** Create an issue the worker's `task_query` selects. */
  createReadyIssue(): Promise<{ key: string }>;
  /** Fail when any token, raw or URL-encoded, appears in `texts`, the worker log or its run records. */
  expectNoSecrets(...texts: string[]): void;
  /** No request went anywhere the fakes do not model. */
  expectContained(): void;
}

/** Environment that points the CLI and worker at the fakes. */
export function jiraOAuthWorkerEnv(fakes: {
  jira: FakeJiraTracker;
  atlassian: FakeAtlassian;
  relay: FakeRelay;
  auth: FakeSupabaseAuth;
  proxy: RecordingProxy;
}): Record<string, string> {
  // Only the tracker choice and the project key: no site URL, email or token.
  const { TASK_TRACKER, JIRA_DEFAULT_PROJECT_KEY } = fakes.jira.environment();
  return {
    TASK_TRACKER: TASK_TRACKER!,
    JIRA_DEFAULT_PROJECT_KEY: JIRA_DEFAULT_PROJECT_KEY!,
    WORKER_RELAY_URL: fakes.relay.url,
    E2E_SUPABASE_URL: fakes.auth.url,
    E2E_ATLASSIAN_URL: fakes.atlassian.url,
    BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD} --preload ${ATLASSIAN_PRELOAD}`,
    TZ: "UTC",
    ...proxyEnvironment(fakes.proxy.url),
  };
}

/**
 * After {@link WorkerFixture.prepare}: save the session `devintern worker login`
 * would have saved, and push the per-project Jira statuses with the repo.
 */
export async function signInAndPushJiraSettings(
  daemon: WorkerFixture,
  jira: FakeJiraTracker,
  session: { accessToken: string; refreshToken: string },
  expiresInSeconds = 3_600,
): Promise<void> {
  const sessionDir = join(daemon.workspaceDir, "state", "code");
  mkdirSync(sessionDir, { recursive: true });
  const sessionPath = join(sessionDir, ".auth-session.json");
  writeFileSync(
    sessionPath,
    JSON.stringify({
      ...session,
      expiresAt: Math.floor(Date.now() / 1000) + expiresInSeconds,
      user: { id: "e2e-user", email: "e2e@example.invalid", createdAt: null },
    }),
    { mode: 0o600 },
  );
  chmodSync(sessionPath, 0o600);
  // Project settings travel with the repo; force-add the per-project Jira statuses.
  const settingsDir = join(daemon.seed, ".devintern-code");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(
    join(settingsDir, "settings.json"),
    `${JSON.stringify(buildTrackerSettings("jira", jira.projectKey(), statusesFor(jira)), null, 2)}\n`,
  );
  const seedGit = (...args: string[]) => checkedCommand(["git", ...args], daemon.seed, daemon.env);
  await seedGit("add", "-f", ".devintern-code/settings.json");
  await seedGit("commit", "-m", "Add Jira project settings");
  await seedGit("push");
}

/**
 * Prepare a signed-in workspace that polls Jira every second, run `body`, and
 * release every server, process and directory. The test seeds the credential
 * and starts the worker itself.
 */
export async function withJiraOAuthWorker(
  body: (rig: JiraOAuthWorker) => Promise<void>,
  options: { expiredSession?: boolean } = {},
): Promise<void> {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const marker = `E2EJIRAOAUTH${nonce}`;
  const relayToken = `drt_e2e${nonce}`;
  const sessionSeconds = options.expiredSession ? -60 : 3_600;
  const session = {
    accessToken: fakeAccessToken("e2e-user", sessionSeconds),
    refreshToken: `e2e-session-refresh-${nonce}`,
  };
  // What the sign-in server and relay accept: the stored pair, or its successor once expired.
  const accepted = options.expiredSession
    ? {
        accessToken: fakeAccessToken("e2e-user"),
        refreshToken: `e2e-session-renewed-${nonce}`,
      }
    : session;
  const cleanups: Array<() => unknown> = [];
  try {
    const jira = new FakeJiraTracker({ statuses: { pr: "In Progress" }, wallClock: true });
    cleanups.unshift(() => jira.cleanup());
    const atlassian = new FakeAtlassian(jira);
    cleanups.unshift(() => atlassian.cleanup());
    const relay = new FakeRelay({
      token: relayToken,
      accessToken: accepted.accessToken,
      capabilities: { linearOAuth: false, jiraOAuth: true },
      connectActions: atlassian.relayAction,
    });
    cleanups.unshift(() => relay.cleanup());
    const auth = new FakeSupabaseAuth(accepted.accessToken);
    cleanups.unshift(() => auth.stop());
    const proxy = await startRecordingProxy();
    cleanups.unshift(() => proxy.close());
    const env = jiraOAuthWorkerEnv({ jira, atlassian, relay, auth, proxy });
    // supabase-js retries an unreachable refresh for about 25 s.
    if (options.expiredSession) env.BUN_OPTIONS += ` --preload ${FAST_AUTH_BACKOFF_PRELOAD}`;
    const daemon = new WorkerFixture({
      tracker: "jira",
      workerTaskArgs: "--create-pr --skip-clarity-check",
      workspaceTomlExtra: [
        `task_query = ${JSON.stringify(`text ~ "${marker}"`)}`,
        "poll_interval = 1",
      ].join("\n"),
      env,
    });
    // The worker goes first, so it is not polling services that just vanished.
    cleanups.unshift(() => daemon.dispose());
    await daemon.prepare();
    await signInAndPushJiraSettings(daemon, jira, session, sessionSeconds);

    const credentialPath = (file: string) => join(daemon.workspaceDir, "credentials", file);
    const seeded: string[] = [];
    await body({
      marker,
      jira,
      atlassian,
      relay,
      proxy,
      daemon,
      auth,
      restoreSignIn() {
        auth.comeUp();
        auth.allowRefresh({ from: session.refreshToken, ...accepted });
      },
      seedCredential(fields = {}, file = "jira.json") {
        const credential = {
          version: 1,
          accessToken: atlassian.accessToken,
          refreshToken: atlassian.refreshToken,
          expiresAt: Date.now() + 3_600_000,
          cloudId: atlassian.site.id,
          siteUrl: atlassian.site.url,
          siteName: atlassian.site.name,
          accountId: "acct-e2e",
          accountName: "DevIntern Bot",
          scopes: ["read:jira-work", "write:jira-work", "manage:jira-webhook", "offline_access"],
          clientId: "e2e-client",
          ...fields,
        };
        seeded.push(credential.accessToken, credential.refreshToken);
        mkdirSync(join(daemon.workspaceDir, "credentials"), { recursive: true, mode: 0o700 });
        writeFileSync(credentialPath(file), JSON.stringify(credential), { mode: 0o600 });
        return credential;
      },
      readCredential: (file = "jira.json") =>
        JSON.parse(readFileSync(credentialPath(file), "utf8")) as StoredJiraCredential,
      createReadyIssue: () =>
        jira.createTicket({
          title: "Expand the greeting",
          body: `# Expand the greeting\n\nChange the greeting to Hello, world! and run bun test.\n\n${marker}\n`,
        }),
      expectNoSecrets(...texts) {
        const logFiles = readdirSync(daemon.workspaceDir, { recursive: true, encoding: "utf8" })
          .filter((name) => name.endsWith(".log"))
          .map((name) => readFileSync(join(daemon.workspaceDir, name), "utf8"));
        const haystack = [daemon.logs, JSON.stringify(daemon.runRecords()), ...logFiles, ...texts];
        const secrets = [
          relayToken,
          session.accessToken,
          session.refreshToken,
          accepted.accessToken,
          accepted.refreshToken,
          ...atlassian.issuedTokens,
          ...seeded,
        ];
        const leaked = secrets.some((secret) =>
          haystack.some(
            (text) => text.includes(secret) || text.includes(encodeURIComponent(secret)),
          ),
        );
        // A boolean, so a failure does not print the secret.
        expect(leaked, "a credential appears in output, logs or run records").toBe(false);
      },
      expectContained() {
        expect(relay.unexpectedRequests).toEqual([]);
        expect(jira.unexpectedRequests).toEqual([]);
        expect(proxy.requests()).toEqual([]);
      },
    });
  } finally {
    await releaseAll(cleanups);
  }
}

/** Run every cleanup, even after one fails, then report all failures together. */
async function releaseAll(cleanups: Array<() => unknown>): Promise<void> {
  const failures: unknown[] = [];
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "Cleanup left residue");
}
