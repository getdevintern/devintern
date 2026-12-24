/**
 * Free for public repositories on a running worker: a repository's visibility
 * changes under it, and scheduled work is held until a paid license arrives.
 *
 * The workspace comes from `helpers/public-repos-worker.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import type { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { addLocalRepo, editToml, enqueue, withFreeWorker } from "../../helpers/public-repos-worker";
import { PAID } from "../../helpers/signed-in-worker";
import type { Session } from "../../helpers/signed-in-worker";
import { automationTable } from "../../helpers/worker";
import { FakeJiraTracker } from "../../providers/fake-jira";

const cliTest = test.skipIf(!existsSync(cliPath));

const PROMPT = "Change the greeting to Hello, world! and run bun test.";
/** Never fires on its own; the test moves the durable cursor to make it due. */
const NEVER_CRON = "0 0 1 1 *";
const FAST_ACCESS_CHECK = resolve(
  import.meta.dir,
  "../../helpers/fast-access-check-tick-preload.cjs",
);
const HELD_PRIMARY = '⏸️  Holding "fixture" needs a Solo or Team license';
const PUBLIC_AGAIN = '▶️  "fixture" is public; running it again.';

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

/**
 * Apply a change that alters nothing the test relies on. An applied reload makes
 * the worker look every repository's visibility up again.
 */
function touchConfig(offline: GitHubOfflineWorker, id: string): void {
  const table = automationTable({ id, enabled: false, cron: NEVER_CRON, prompt: PROMPT });
  editToml(offline, (toml) => `${toml}\n${table.join("\n")}\n`);
}

/** Neither the session tokens nor the GitHub token reached the worker log. */
function expectNoSecretInLogs(offline: GitHubOfflineWorker, session: Session): void {
  const secrets = [session.accessToken, session.refreshToken, offline.github.token];
  const forms = secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
  // A boolean, so a failure cannot print a token.
  expect(forms.some((form) => offline.worker.logs.includes(form))).toBe(false);
}

cliTest(
  "a running worker follows its repository's visibility from private to public and back",
  () =>
    withFreeWorker(async (offline, _license, session) => {
      const { worker, github } = offline;
      github.repoPrivate = true;
      const first = await enqueue(offline, "First task");
      worker.start();
      await worker.waitForReady();
      await worker.waitForOutput(/Holding "fixture" needs a Solo or Team license/);
      // Long enough for several drain ticks.
      await Bun.sleep(3_000);
      expect(worker.injectedTask(first.id)?.status, offline.detail()).toBe("pending");
      expect(worker.agentInvocations()).toEqual([]);
      expect(github.created).toBeUndefined();

      github.repoPrivate = false;
      touchConfig(offline, "reload-public");
      const { task: ran } = await worker.waitForSettled(first.id);
      expect(ran.status, offline.detail()).toBe("done");
      expect(worker.logs).toContain(PUBLIC_AGAIN);
      expect(github.created?.head, offline.detail()).toBe(`feature/${first.task_key}`);
      expect(worker.runRecords(first.task_key).map((run) => run.status)).toEqual(["succeeded"]);
      expect(worker.agentInvocations().map((call) => call.mode)).toEqual(["implement"]);

      github.repoPrivate = true;
      touchConfig(offline, "reload-private");
      await worker.waitFor("the repository to be held again", () =>
        occurrences(worker.logs, HELD_PRIMARY) === 2 ? true : undefined,
      );
      const second = await enqueue(offline, "Second task");
      await Bun.sleep(3_000);
      expect(worker.injectedTask(second.id)?.status, offline.detail()).toBe("pending");
      expect(worker.runRecords(second.task_key)).toEqual([]);
      expect(worker.agentInvocations()).toHaveLength(1);
      expect(worker.exitStatus, offline.detail()).toBeUndefined();
      await worker.stop();
      expectNoSecretInLogs(offline, session);
    }),
  120_000,
);

const ESTIMATION_ID = "groom";
const SCHEDULES = ["auto-public", "auto-held", `estimation:${ESTIMATION_ID}`];
const STORY_POINTS_FIELD = "customfield_10016";
const HELD_ESTIMATION = `⏸️  Holding "estimation ${ESTIMATION_ID}" needs a Solo or Team license`;

/** Two automations (public and unknown-visibility repository) and one Jira estimation. */
function addScheduledWork(
  offline: GitHubOfflineWorker,
  tracker: FakeJiraTracker,
  query: string,
): void {
  const { worker } = offline;
  addLocalRepo(offline);
  const automations = [
    { id: "auto-public", repo: "fixture" },
    { id: "auto-held", repo: "local-only" },
  ].flatMap((entry) =>
    automationTable({ ...entry, cron: NEVER_CRON, prompt: PROMPT, openPr: false }),
  );
  const estimation = [
    "[[estimations]]",
    `id = "${ESTIMATION_ID}"`,
    "enabled = true",
    `cron = "${NEVER_CRON}"`,
    `query = ${JSON.stringify(query)}`,
  ];
  editToml(offline, (toml) =>
    [
      toml.replace('tracker = "markdown"', 'tracker = "jira"'),
      ...automations,
      ...estimation,
      "",
    ].join("\n"),
  );
  Object.assign(worker.env, tracker.environment());
  // The sweep runs in the workspace home, so its settings live there.
  const settingsDir = join(worker.workspaceDir, ".devintern-code");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(
    join(settingsDir, "settings.json"),
    JSON.stringify({
      jira: { projects: { [tracker.projectKey()]: { storyPointsField: STORY_POINTS_FIELD } } },
    }),
  );
}

cliTest(
  "only public scheduled work runs until a paid license releases the rest",
  () => {
    const tracker = new FakeJiraTracker();
    return withFreeWorker(
      async (offline, license, session) => {
        const { worker, github } = offline;
        github.repoPrivate = false;
        // Old enough to pass the sweep's 24 h gate, so a sweep would write to it.
        tracker.setNow(Date.now() - 48 * 60 * 60 * 1000);
        const ticket = await tracker.createTicket({
          title: "Expand the greeting",
          body: `# Expand the greeting\n\n${PROMPT}\n\nE2EPUBLICREPOS\n`,
        });
        tracker.setNow(Date.now());
        addScheduledWork(offline, tracker, 'text ~ "E2EPUBLICREPOS"');

        worker.start();
        await worker.waitForReady();
        await worker.waitFor("every schedule to be registered", () =>
          worker.automationSchedules().length === SCHEDULES.length ? true : undefined,
        );
        await worker.stop();
        for (const id of SCHEDULES) worker.setScheduleNextDue(id, Date.now() - 1_000);
        worker.start();
        await worker.waitForReady();

        const publicRun = await worker.waitForAutomationRun("auto-public", 45_000);
        expect(publicRun.status, offline.detail()).toBe("succeeded");
        await worker.waitForOutput(/Holding "estimation groom"/);
        await Bun.sleep(3_000);
        expect(worker.automationRuns("auto-held"), offline.detail()).toEqual([]);
        expect(worker.runRecords().map((run) => run.automation_id)).toEqual(["auto-public"]);
        expect(worker.agentInvocations().map((call) => call.automation)).toEqual(["auto-public"]);
        expect(occurrences(worker.logs, HELD_ESTIMATION), offline.detail()).toBe(1);
        expect(tracker.searches).toEqual([]);
        expect(await tracker.listComments(ticket.key)).toEqual([]);
        for (const row of worker.automationSchedules()) {
          if (row.automation_id === "auto-public") continue;
          expect(row.next_due_at, row.automation_id).toBeLessThan(Date.now());
          expect(row.last_scheduled_at, row.automation_id).toBeNull();
        }

        license.answerCheck(session.accessToken, PAID);
        // The held schedulers look again on their 30 s heartbeat.
        const heldRun = await worker.waitForAutomationRun("auto-held", 60_000);
        expect(heldRun.status, offline.detail()).toBe("succeeded");
        await worker.waitFor(
          "the released estimation to search the tracker",
          () => (tracker.searches.length > 0 ? true : undefined),
          60_000,
        );
        await worker.waitForOutput(/✅ \[estimation:groom\] completed/, 60_000);
        expect(await tracker.listComments(ticket.key), offline.detail()).toHaveLength(1);
        await Bun.sleep(3_000);
        expect(worker.automationRuns("auto-held")).toHaveLength(1);
        expect(worker.automationRuns("auto-public")).toHaveLength(1);
        expect(
          worker.agentInvocations().filter((call) => call.automation === "auto-held"),
        ).toHaveLength(1);
        expect(tracker.unexpectedRequests).toEqual([]);
        await worker.stop();
        expectNoSecretInLogs(offline, session);
      },
      { daemonBunArgs: ["--preload", FAST_ACCESS_CHECK] },
    ).finally(() => tracker.stop());
  },
  180_000,
);
