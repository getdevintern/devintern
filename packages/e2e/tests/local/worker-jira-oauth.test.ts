/**
 * Jira Cloud OAuth end to end, fully offline: `devintern worker connect jira`
 * from a headless start to a registered webhook, then the worker picking up an
 * issue from a relayed Jira delivery with only the OAuth connection (no
 * `JIRA_EMAIL`, `JIRA_API_TOKEN` or `JIRA_BASE_URL` anywhere).
 *
 * - `FakeRelay` answers `/v1/capabilities` (`jiraOAuth`) and the Jira OAuth
 *   `/v1/connect` actions through `FakeAtlassian.relayAction`, and carries the
 *   delivery `/ingest/jira-app` would produce (a `task.changed` for source
 *   `jira`, which is how the worker sees the relay's Jira route).
 * - `FakeAtlassian` plays `https://api.atlassian.com`: a Bun preload rewrites
 *   the CLI's and the worker's requests onto it. It accepts only the OAuth
 *   bearer token and keeps the issues in a `FakeJiraTracker`.
 * - A recording proxy refuses and records any other request that leaves the machine.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { join, resolve } from "node:path";
import { FAKE_RELAY_WORKER_ID, FakeRelay } from "../../helpers/fake-relay";
import { statusesFor } from "../../helpers/offline-jira";
import { command, checkedCommand } from "../../helpers/process";
import type { CommandResult } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { IMPLEMENTATION_COMMENT_MARKER } from "../../helpers/tracker-lifecycle";
import { buildTrackerSettings } from "../../helpers/tracker-scenario";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { FakeAtlassian } from "../../providers/fake-atlassian";
import { FakeJiraTracker } from "../../providers/fake-jira";
import { FakeSupabaseAuth, fakeAccessToken } from "../../providers/fake-supabase-auth";

const SUPABASE_PRELOAD = resolve(import.meta.dir, "../../helpers/supabase-redirect-preload.cjs");
const ATLASSIAN_PRELOAD = resolve(import.meta.dir, "../../helpers/atlassian-redirect-preload.cjs");

function redact(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    redacted = redacted.replaceAll(secret, "[redacted]");
    redacted = redacted.replaceAll(encodeURIComponent(secret), "[redacted]");
  }
  return redacted;
}

/** The `--json` document a connect command printed. */
function connectDocument(result: CommandResult): Record<string, any> {
  return JSON.parse(result.stdout) as Record<string, any>;
}

test.skipIf(!existsSync(cliPath))(
  "connect jira --no-wait --json exits 2 with a runnable step, completes, and the worker runs an issue from a relayed Jira delivery",
  async () => {
    const nonce = crypto.randomUUID().replace(/-/g, "");
    const marker = `E2EJIRAOAUTH${nonce}`;
    const relayToken = `drt_e2e${nonce}`;
    const signInToken = fakeAccessToken("e2e-user");
    const refreshToken = `e2e-refresh-${nonce}`;

    let tracker: FakeJiraTracker | undefined;
    let atlassian: FakeAtlassian | undefined;
    let relay: FakeRelay | undefined;
    let auth: FakeSupabaseAuth | undefined;
    let proxy: RecordingProxy | undefined;
    let worker: WorkerFixture | undefined;
    let failure: unknown;
    try {
      tracker = new FakeJiraTracker({ statuses: { pr: "In Progress" }, wallClock: true });
      const jira = tracker;
      atlassian = new FakeAtlassian(jira);
      const site = atlassian;
      relay = new FakeRelay({
        token: relayToken,
        holdMs: 1_000,
        accessToken: signInToken,
        capabilities: { linearOAuth: false, jiraOAuth: true },
        connectActions: site.relayAction,
      });
      const fakeRelay = relay;
      auth = new FakeSupabaseAuth(signInToken);
      proxy = await startRecordingProxy();
      const refusing = proxy;

      const secrets = [
        relayToken,
        signInToken,
        refreshToken,
        site.accessToken,
        site.refreshToken,
        jira.environment().JIRA_API_TOKEN ?? "",
      ];
      // Only the task query and the project key: no site URL, email or token.
      const { TASK_TRACKER, JIRA_DEFAULT_PROJECT_KEY } = jira.environment();
      worker = new WorkerFixture({
        tracker: "jira",
        workerTaskArgs: "--create-pr --skip-clarity-check",
        // Far longer than the test, so polling only runs its startup tick.
        workspaceTomlExtra: [
          `task_query = ${JSON.stringify(`text ~ "${marker}"`)}`,
          "poll_interval = 3600",
        ].join("\n"),
        env: {
          TASK_TRACKER: TASK_TRACKER!,
          JIRA_DEFAULT_PROJECT_KEY: JIRA_DEFAULT_PROJECT_KEY!,
          WORKER_RELAY_URL: fakeRelay.url,
          E2E_SUPABASE_URL: auth.url,
          E2E_ATLASSIAN_URL: site.url,
          BUN_OPTIONS: `--preload ${SUPABASE_PRELOAD} --preload ${ATLASSIAN_PRELOAD}`,
          TZ: "UTC",
          ...proxyEnvironment(refusing.url),
        },
      });
      const daemon = worker;
      const diagnostics = (detail = ""): string =>
        redact(
          [
            detail,
            `relay connect: ${JSON.stringify(fakeRelay.connectRequests)}`,
            `relay unexpected: ${JSON.stringify(fakeRelay.unexpectedRequests)}`,
            `atlassian: ${JSON.stringify(site.gatewayRequests)}`,
            `atlassian refused: ${JSON.stringify(site.unauthorizedRequests)}`,
            `jira unexpected: ${JSON.stringify(jira.unexpectedRequests)}`,
            `runs: ${JSON.stringify(daemon.runRecords())}`,
            daemon.tail(),
          ].join("\n"),
          secrets,
        );
      const devintern = (args: string[]) =>
        command([process.execPath, cliPath, ...args], daemon.root, daemon.env);
      /** Run a next step's `command` as printed. */
      const runStep = (step: { command: string }) => {
        expect(step.command).toStartWith("devintern worker connect jira");
        return devintern(step.command.split(" ").slice(1));
      };

      await daemon.prepare();
      // The session `devintern worker login` would have saved.
      const sessionDir = join(daemon.workspaceDir, "state", "code");
      mkdirSync(sessionDir, { recursive: true });
      const sessionPath = join(sessionDir, ".auth-session.json");
      writeFileSync(
        sessionPath,
        JSON.stringify({
          accessToken: signInToken,
          refreshToken,
          expiresAt: Math.floor(Date.now() / 1000) + 3_600,
          user: { id: "e2e-user", email: "e2e@example.invalid", createdAt: null },
        }),
        { mode: 0o600 },
      );
      chmodSync(sessionPath, 0o600);
      // Project settings travel with the repo; force-add the per-project Jira statuses.
      const statuses = statusesFor(jira);
      const settingsDir = join(daemon.seed, ".devintern-code");
      mkdirSync(settingsDir, { recursive: true });
      writeFileSync(
        join(settingsDir, "settings.json"),
        `${JSON.stringify(buildTrackerSettings("jira", jira.projectKey(), statuses), null, 2)}\n`,
      );
      const seedGit = (...args: string[]) =>
        checkedCommand(["git", ...args], daemon.seed, daemon.env);
      await seedGit("add", "-f", ".devintern-code/settings.json");
      await seedGit("commit", "-m", "Add Jira project settings");
      await seedGit("push");

      // 1. Headless start: nothing to do but approve ---------------------------
      const started = await devintern(["worker", "connect", "jira", "--no-wait", "--json"]);
      expect(started.exitCode, diagnostics(started.stderr)).toBe(2);
      const pending = connectDocument(started);
      expect(pending).toMatchObject({ target: "jira", result: "action_required" });
      const [authorize] = pending.nextSteps;
      expect(authorize).toMatchObject({ id: "jira_authorize" });
      expect(authorize.url).toStartWith("https://auth.atlassian.com/authorize");
      expect(authorize.message).toContain("appear as the Atlassian account that approves");
      expect(started.stdout).not.toContain(site.accessToken);

      // Not approved yet: `--status` waits and prints the url again, nothing is connected.
      const waiting = await runStep(authorize);
      expect(waiting.exitCode, diagnostics(waiting.stderr)).toBe(0);
      expect(`${waiting.stdout}${waiting.stderr}`).toContain(
        "https://auth.atlassian.com/authorize",
      );
      expect(existsSync(join(daemon.workspaceDir, "credentials", "jira.json"))).toBe(false);
      expect(site.webhooks.size).toBe(0);

      // 2. Approve, then finish with the printed command -----------------------
      site.approve();
      const finished = await runStep(authorize);
      expect(finished.exitCode, diagnostics(finished.stderr)).toBe(0);
      const connected = connectDocument(finished);
      expect(connected).toMatchObject({
        target: "jira",
        result: "connected",
        credential: { kind: "oauth" },
      });
      const credentialPath = join(daemon.workspaceDir, "credentials", "jira.json");
      expect(existsSync(credentialPath), diagnostics()).toBe(true);
      expect(statSync(credentialPath).mode & 0o777).toBe(0o600);
      // The webhook goes to the relay's Jira app route, for the project's events.
      const hooks = [...site.webhooks.values()];
      expect(hooks, diagnostics()).toHaveLength(1);
      expect(hooks[0]!.url).toBe(`${fakeRelay.url}/ingest/jira-app`);
      expect(hooks[0]!.jqlFilter).toContain(jira.projectKey());
      expect(hooks[0]!.events).toContain("jira:issue_updated");
      const registered = site.relayActions.find((body) => body.action === "register-jira-app");
      expect(registered).toMatchObject({
        cloudId: site.site.id,
        webhookIds: hooks.map((hook) => hook.id),
        workerId: FAKE_RELAY_WORKER_ID,
      });
      // The relay only ever received tokens in the exchange response, never a refresh from here.
      expect(site.relayActions.filter((body) => body.action === "jira-oauth-refresh")).toEqual([]);

      // 3. The worker uses the connection to run a relayed issue ---------------
      daemon.start();
      await daemon.waitForReady();
      await daemon.waitForOutput(/Relay connected: .* \(Mode 2\)/, 20_000, "the relay acquirer");
      // The startup poll tick reads Jira before the eligible issue exists, so
      // only the relayed delivery can be what runs it.
      await daemon.waitFor(
        "the startup poll tick to query Jira with the OAuth token",
        () => (jira.searches.length > 0 ? true : undefined),
        30_000,
      );
      expect(daemon.runRecords(), diagnostics()).toEqual([]);

      const issue = await jira.createTicket({
        title: "Expand the greeting",
        body: `# Expand the greeting\n\nChange the greeting to Hello, world! and run bun test.\n\n${marker}\n`,
      });
      const branch = `feature/${issue.key.toLowerCase()}`;
      fakeRelay.publishTaskChanged({
        task: issue.key,
        source: "jira",
        deliveryId: `dlv-jira-app-${nonce}`,
      });
      const run = await daemon.waitFor(
        `a terminal run for ${issue.key}`,
        () =>
          daemon
            .runRecords(issue.key)
            .find((record) => record.status !== "in_progress" && record.finished_at !== null),
        90_000,
      );
      const delivered = diagnostics();
      expect(run.status, delivered).toBe("succeeded");
      expect(run.branch, delivered).toBe(branch);
      expect(await daemon.remoteBranches(), delivered).toContain(branch);
      expect(await daemon.branchFile(branch, "src/greeting.ts"), delivered).toContain(
        "Hello, world!",
      );
      expect(await jira.getStatus(issue.key), delivered).toBe(statuses.prStatus);
      const comments = await jira.listComments(issue.key);
      expect(
        comments.filter((comment) => comment.body.includes(IMPLEMENTATION_COMMENT_MARKER)),
        delivered,
      ).toHaveLength(1);
      expect(daemon.logs, delivered).toContain(`[fleet] relay task ${issue.key} is ready`);

      // Everything went through the OAuth bearer token; nothing leaked or left the machine.
      expect(site.unauthorizedRequests, delivered).toEqual([]);
      expect(
        site.gatewayRequests.some((entry) => entry.includes("/rest/api/3/issue/")),
        delivered,
      ).toBe(true);
      for (const secret of secrets) {
        expect(daemon.logs.includes(secret), "worker logs contain a credential").toBe(false);
        for (const output of [started, waiting, finished]) {
          expect(`${output.stdout}${output.stderr}`.includes(secret)).toBe(false);
        }
      }
      expect(fakeRelay.unexpectedRequests, delivered).toEqual([]);
      expect(jira.unexpectedRequests, delivered).toEqual([]);
      expect(refusing.requests(), delivered).toEqual([]);
    } catch (error) {
      failure = error;
    } finally {
      const residue: string[] = [];
      const attempt = async (label: string, step: () => Promise<unknown> | unknown) => {
        try {
          await step();
        } catch (error) {
          residue.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      // Stop the worker first so it is not polling services that just vanished.
      await attempt("worker fixture", () => worker?.dispose());
      await attempt("fake relay", () => relay?.cleanup());
      await attempt("fake Atlassian", () => atlassian?.cleanup());
      await attempt("fake Jira", () => tracker?.cleanup());
      await attempt("fake Supabase auth", () => auth?.stop());
      await attempt("recording proxy", () => proxy?.close());
      if (residue.length > 0) {
        const residueError = new Error(`Cleanup left residue:\n${residue.join("\n")}`);
        if (failure) console.error(residueError.message);
        else failure = residueError;
      }
    }
    if (failure) throw failure;
  },
  // Three CLI commands, one worker start, and one implementation run.
  180_000,
);
