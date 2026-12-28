/**
 * Shared scenario for the Linear agent session tests: one issue delegated to the
 * app, a built `devintern worker` that serves it through a fake relay with the
 * agent held at a gate, and a loopback GitLab forge for the merge request.
 * Linear auth is a seeded OAuth credential.
 */

import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeLinearTracker } from "../providers/fake-linear";
import type { FakeGitlabForge } from "./fake-gitlab-forge";
import { FakeRelay } from "./fake-relay";
import { writeLinearOAuthCredential } from "./linear-oauth-credential";
import { writeRelayState } from "./relay-state";
import { redactSecrets, releaseAll, startForgeRemote } from "./tracker-forge-pr";
import { LOADED_WAIT_MS } from "./wait-limits";
import { WorkerFixture } from "./worker";
import { randomToken } from "./worker-doctor";

/** Far longer than the test, so polling only runs its startup tick. */
const POLL_INTERVAL_SECONDS = 3600;
const BODY = "# Expand the greeting\n\nChange the greeting to Hello, world! and run bun test.";

export interface Scenario {
  tracker: FakeLinearTracker;
  relay: FakeRelay;
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  key: string;
  branch: string;
  sessionId: string;
  nonce: string;
  /** Opens the fake agent's gate, letting the held run finish. */
  openGate: () => void;
  /** Set once the worker's `git push` landed and is being held; see `holdPush`. */
  pushLanded: () => boolean;
  /** Let a held `git push` return. */
  releasePush: () => void;
  waitForCursor: (cursor: number, label: string) => Promise<unknown>;
  detail: () => string;
}

interface ScenarioOptions {
  /** Hold the worker's `git push` once it landed, until the test releases it. */
  holdPush?: boolean;
  /** Extra worker environment. */
  env?: Record<string, string>;
  /**
   * `poll_interval` in seconds, which also times the retry of waiting
   * delegations and replies. Defaults to longer than any test.
   */
  pollIntervalSeconds?: number;
  /** Copy every agent prompt to `<worker root>/agent-prompts`. */
  agentPromptFile?: boolean;
}

/**
 * Seed one issue delegated to the app, a worker that serves it through the
 * relay with the agent held at a gate, and run `body`; release everything
 * afterwards, attempting every step.
 */
export async function withLinearSessionScenario(
  body: (scenario: Scenario) => Promise<void>,
  options: ScenarioOptions = {},
): Promise<void> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the forge fixture");
  const nonce = crypto.randomUUID().replace(/-/g, "").toUpperCase();
  const relayToken = randomToken("E2ERELAY");
  const oauthToken = randomToken("E2ELINEAROAUTH");
  const forgeToken = randomToken("E2EGITLAB");
  const secrets = [relayToken, oauthToken, forgeToken];
  // The delegated issue does not carry it, so the query can never select it.
  const query = JSON.stringify({ description: { containsIgnoreCase: `E2EQUERY${nonce}` } });

  let relay: FakeRelay | undefined;
  let tracker: FakeLinearTracker | undefined;
  let worker: WorkerFixture | undefined;
  let forge: FakeGitlabForge | undefined;
  let failure: unknown;
  try {
    relay = new FakeRelay({ token: relayToken, holdMs: 1_000 });
    tracker = new FakeLinearTracker({ clock: "wall", oauthToken });
    const fakeRelay = relay;
    const linear = tracker;
    // OAuth is the only credential: without a stored connection the API is null.
    const { LINEAR_API_KEY: _key, ...linearEnv } = linear.environment();
    worker = new WorkerFixture({
      tracker: "linear",
      rootPrefix: "devintern-e2e-worker-linear-session-",
      workerTaskArgs: "--create-pr --skip-clarity-check",
      workspaceTomlExtra: [
        `task_query = ${JSON.stringify(query)}`,
        `poll_interval = ${options.pollIntervalSeconds ?? POLL_INTERVAL_SECONDS}`,
      ].join("\n"),
      env: { ...linearEnv, WORKER_RELAY_URL: fakeRelay.url },
    });
    const daemon = worker;
    const gate = join(daemon.root, "agent-gate");
    daemon.env.E2E_AGENT_GATE = gate;
    Object.assign(daemon.env, options.env);
    if (options.agentPromptFile) {
      daemon.env.E2E_AGENT_PROMPT_FILE = join(daemon.root, "agent-prompts");
    }
    const pushLanded = join(daemon.root, "push-landed");
    const pushRelease = join(daemon.root, "push-release");

    const issue = await linear.createTicket({ title: "Expand the greeting", body: BODY });
    linear.delegateToApp(issue.key);
    const branch = `feature/${issue.key.toLowerCase()}`;
    const sessionId = `session-${nonce.toLowerCase()}`;

    await daemon.prepare();
    // No workflow states are configured: a delegated issue moves to a started state.
    writeLinearOAuthCredential(daemon.workspaceDir, oauthToken);
    writeRelayState(daemon.workspaceDir, fakeRelay.url, relayToken);
    forge = await startForgeRemote(daemon, {
      gitBin,
      sourceBranch: branch,
      token: forgeToken,
      ...(options.holdPush
        ? { holdPush: { markerPath: pushLanded, releasePath: pushRelease, timeoutSeconds: 120 } }
        : {}),
    });
    const f = forge;

    daemon.start();
    await daemon.waitForReady(LOADED_WAIT_MS);
    await daemon.waitForOutput(
      /Relay connected: .* \(Mode 2\)/,
      LOADED_WAIT_MS,
      "the relay acquirer",
    );
    // The startup poll has read Linear, so only the relay can start the issue.
    await daemon.waitFor(
      "the startup poll tick to query Linear",
      () => (linear.operations.includes("SearchIssues") ? true : undefined),
      LOADED_WAIT_MS,
    );
    expect(daemon.runRecords(), "no run before the delegation").toEqual([]);

    await body({
      tracker: linear,
      relay: fakeRelay,
      worker: daemon,
      forge: f,
      key: issue.key,
      branch,
      sessionId,
      nonce,
      openGate: () => writeFileSync(gate, "open"),
      pushLanded: () => existsSync(pushLanded),
      releasePush: () => writeFileSync(pushRelease, "release"),
      waitForCursor: (cursor, label) =>
        daemon.waitFor(
          label,
          () =>
            fakeRelay.requests.some((request) => request.cursor === String(cursor))
              ? true
              : undefined,
          LOADED_WAIT_MS,
        ),
      detail: () =>
        redactSecrets(
          [
            `relay unexpected: ${JSON.stringify(fakeRelay.unexpectedRequests)}`,
            `linear operations: ${JSON.stringify(linear.operations)}`,
            `linear unexpected: ${JSON.stringify(linear.unexpectedOperations)}`,
            `activities: ${JSON.stringify(linear.agentSessions.activities(sessionId).map((a) => a.content))}`,
            `plans: ${JSON.stringify(linear.agentSessions.planUpdates.map((p) => p.plan))}`,
            `forge unexpected: ${JSON.stringify(f.unexpected)}`,
            `runs: ${JSON.stringify(daemon.runRecords())}`,
            `agent: ${JSON.stringify(daemon.agentInvocations())}`,
            daemon.tail(),
          ].join("\n"),
          secrets,
        ),
    });
    for (const secret of secrets) {
      expect(daemon.logs.includes(secret), "worker logs contain a credential").toBe(false);
    }
    for (const secret of secrets) {
      expect(
        JSON.stringify(linear.agentSessions.activityLog).includes(secret),
        "a session activity contains a credential",
      ).toBe(false);
    }
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake relay", () => relay?.cleanup()],
        ["fake GitLab forge", () => forge?.stop()],
        ["fake Linear server", () => tracker?.cleanup()],
      ],
      failure,
      secrets,
    );
  }
  if (failure) throw failure;
}

/** Rows of `agent_sessions` by status, read from the worker's state database. */
export function sessionStatuses(dbPath: string): Array<{ session_id: string; status: string }> {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .query("SELECT session_id, status FROM agent_sessions ORDER BY created_at")
      .all() as Array<{ session_id: string; status: string }>;
  } finally {
    db.close();
  }
}

/** Wait for the held agent to start, which means the run is in progress. */
export async function waitForRunInProgress(s: Scenario) {
  await s.worker.waitFor(
    `the agent of ${s.key} to start`,
    () => (s.worker.agentInvocations().length > 0 ? true : undefined),
    LOADED_WAIT_MS,
  );
  expect(
    s.worker.runRecords(s.key).map((run) => run.status),
    s.detail(),
  ).toEqual(["in_progress"]);
}
