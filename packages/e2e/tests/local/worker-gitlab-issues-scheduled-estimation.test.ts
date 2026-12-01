/**
 * Worker `[[estimations]]` schedule against the offline GitLab Issues fake.
 *
 * A due sweep runs `devintern --estimate --query <query> --no-git`
 * (`estimationCliArgs`) as an `estimate`-origin child attributed to the
 * estimation id. GitLab issues have no story-points field
 * (`discoverEstimationField` → `null`), so estimation is comment-only: one
 * marked note per issue (`POST …/issues/:iid/notes`), rewritten in place
 * (`PUT …/notes/:note_id`) on a re-estimate.
 *
 * The query `is:open label:<label>` becomes `state=opened&labels=<label>` on
 * `GET /projects/:id/issues`. The sweep must estimate every eligible match,
 * skip a matching issue younger than 24 hours, leave an unlabelled and a
 * closed labelled decoy alone, write nothing on an unchanged later sweep, and
 * re-estimate only an edited issue by updating its existing note. Mirrors the
 * Linear, Asana, and Azure DevOps scheduled-estimation tests.
 *
 * A refusing recording proxy sits in front of every non-loopback request and
 * must see none.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CleanupFailure } from "../../helpers/cleanup";
import { throwCleanupFailures } from "../../helpers/cleanup";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerAutomationSchedule, WorkerRunRecord } from "../../helpers/worker";
import { cliRunList } from "../../helpers/worker-cli-state";
import { FakeGitLabIssues } from "../../providers/fake-gitlab-issues";

const ESTIMATION_COMMENT_MARKER = "Automated Story Points Estimation";
const ESTIMATION_ID = "gitlab-groom";
/** Durable scheduler key. Estimations are namespaced so they cannot collide with automations. */
const SCHEDULE_KEY = `estimation:${ESTIMATION_ID}`;
const INTERVAL = "15m";
const INTERVAL_MS = 15 * 60 * 1000;
const ESTIMATE_LABEL = "e2e-needs-estimate";
const KEEP = "e2e-keep";
const QUERY = `is:open label:${ESTIMATE_LABEL}`;
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
const COMPLETED_LINE = `[estimation:${ESTIMATION_ID}] completed`;
const COMPLETED_PATTERN = new RegExp(COMPLETED_LINE.replace(/[[\]]/g, "\\$&"));
const STARTED_PATTERN = new RegExp(`\\[estimation:${ESTIMATION_ID}\\] starting scheduled run`, "g");

/** `worker runs --json` entry fields this test reads (`GET /api/runs`). */
interface CliEstimationRun {
  id: number;
  taskKey?: string;
  status: string;
  origin?: string;
  automationId?: string;
}

function scheduleRow(worker: WorkerFixture): WorkerAutomationSchedule | undefined {
  return worker.automationSchedules().find((row) => row.automation_id === SCHEDULE_KEY);
}

function redact(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    redacted = redacted.replaceAll(secret, "[redacted]");
    redacted = redacted.replaceAll(encodeURIComponent(secret), "[redacted]");
  }
  return redacted;
}

function estimationNotes(tracker: FakeGitLabIssues, iid: number) {
  return tracker.notesOf(iid).filter((note) => note.body.includes(ESTIMATION_COMMENT_MARKER));
}

/** Every answered write to the tracker, as `METHOD issues/…`. */
function trackerWrites(tracker: FakeGitLabIssues): string[] {
  return tracker
    .requests()
    .filter((request) => request.method !== "GET")
    .map((request) => `${request.method} ${request.path.replace(/^.*\/issues\//, "issues/")}`);
}

/** Issue-list requests carrying the estimation query's filters. */
function sweepSearches(tracker: FakeGitLabIssues) {
  return tracker
    .searchRequests()
    .filter(
      (search) => search.params.labels === ESTIMATE_LABEL && search.params.state === "opened",
    );
}

function sortedKeys(records: WorkerRunRecord[]): string[] {
  return records.map((record) => record.task_key ?? "").sort();
}

/** The bare remote and the seed checkout stay at the single fixture commit. */
async function assertReadOnlyGit(worker: WorkerFixture): Promise<void> {
  expect(await worker.remoteBranches()).toEqual([worker.baseBranch]);
  expect(
    await checkedCommand(
      ["git", "--git-dir", worker.remote, "rev-list", "--count", worker.baseBranch],
      worker.root,
      worker.env,
    ),
  ).toBe("1");
  expect(await checkedCommand(["git", "status", "--porcelain"], worker.seed, worker.env)).toBe("");
  expect(worker.allTaskWorktrees()).toEqual([]);
}

/** Restart the worker with the estimation occurrence due at `dueAt`. */
async function restartDue(worker: WorkerFixture, dueAt: number): Promise<void> {
  await worker.stop();
  worker.setScheduleNextDue(SCHEDULE_KEY, dueAt);
  worker.start();
  await worker.waitForReady();
}

test.skipIf(!existsSync(cliPath))(
  "scheduled GitLab Issues estimation notes every matching issue once, skips unchanged ones, and updates the note after an edit",
  async () => {
    const tracker = new FakeGitLabIssues({ labels: [ESTIMATE_LABEL, KEEP] });
    let proxy: RecordingProxy | undefined;
    let worker: WorkerFixture | undefined;
    let failure: unknown;
    try {
      proxy = await startRecordingProxy();
      // The only resources this test creates are the loopback fake, the
      // recording proxy, and the temporary worker root. Each is released
      // independently in finally.
      worker = new WorkerFixture({
        tracker: "gitlab",
        rootPrefix: "devintern-e2e-worker-gitlab-est-",
        env: { ...tracker.environment(), ...proxyEnvironment(proxy.url) },
        estimations: [{ id: ESTIMATION_ID, enabled: true, interval: INTERVAL, query: QUERY }],
      });
      const w = worker;
      const p = proxy;
      const diagnostics = (detail = ""): string =>
        redact(
          [
            detail,
            `requests: ${JSON.stringify(tracker.requests().slice(-40))}`,
            `searches: ${JSON.stringify(tracker.searchRequests())}`,
            `runs: ${JSON.stringify(w.runRecords())}`,
            `schedules: ${JSON.stringify(w.automationSchedules())}`,
            `agent: ${JSON.stringify(w.agentInvocations())}`,
            `unexpected: ${JSON.stringify(tracker.unexpectedRequests)}`,
            `proxy: ${JSON.stringify(p.requests())}`,
            w.tail(),
          ]
            .filter(Boolean)
            .join("\n"),
          [tracker.token],
        );

      const createdAt = new Date(Date.now() - TWO_DAYS_MS).toISOString();
      const first = tracker.createIssue({
        title: "Expand the greeting",
        description: "# Expand the greeting\n\nChange the greeting to Hello, world!\n",
        labels: [ESTIMATE_LABEL, KEEP],
        createdAt,
      });
      const second = tracker.createIssue({
        title: "Document the greeting",
        description: "# Document the greeting\n\nAdd a README line for the greeting.\n",
        labels: [ESTIMATE_LABEL],
        createdAt,
      });
      // Old and open, but without the label: outside the query.
      const unlabelled = tracker.createIssue({
        title: "Backlog grooming (unlabelled decoy)",
        description: `# Decoy\n\nMentions ${ESTIMATE_LABEL} only in the description.\n`,
        labels: [KEEP],
        createdAt,
      });
      // Labelled but closed: `is:open` excludes it.
      const closed = tracker.createIssue({
        title: "Old greeting (closed decoy)",
        description: "# Closed decoy\n",
        labels: [ESTIMATE_LABEL],
        state: "closed",
        createdAt,
      });
      // Matches the query but was just created: selected, then skipped (< 24h).
      const young = tracker.createIssue({
        title: "Greeting follow-up (too new)",
        description: "# Too new\n\nThis issue matches the query but was just created.\n",
        labels: [ESTIMATE_LABEL],
      });
      const eligible = [first.key, second.key].sort();
      const matching = [first.iid, second.iid, young.iid].sort((a, b) => a - b);
      const untouchedIids = [unlabelled.iid, closed.iid, young.iid];
      const stamps = new Map(untouchedIids.map((iid) => [iid, tracker.issue(iid).updated_at]));

      await w.prepare();
      // Defaults include --create-pr. The sweep must still stay read-only.
      expect(readFileSync(join(w.workspaceDir, "workspace.toml"), "utf8")).toContain("--create-pr");

      // First start only registers the schedule for a future occurrence.
      w.start();
      await w.waitForReady();
      await w.waitForOutput(
        /Scheduling 1 enabled estimation\(s\)/,
        20_000,
        "the estimation scheduler to register the GitLab entry",
      );
      const registered = await w.waitFor(
        "the estimation schedule to record a future occurrence",
        () => {
          const row = scheduleRow(w);
          return row && row.next_due_at > Date.now() ? row : undefined;
        },
      );
      expect(registered.schedule_spec, diagnostics()).toBe(`interval:${INTERVAL}`);
      expect(registered.last_scheduled_at, diagnostics()).toBeNull();
      expect(w.runRecords(), diagnostics()).toEqual([]);
      expect(sweepSearches(tracker), diagnostics()).toEqual([]);
      expect(trackerWrites(tracker), diagnostics()).toEqual([]);

      // Sweep 1: make the occurrence due without waiting out the interval.
      const firstDue = Date.now() - INTERVAL_MS;
      await restartDue(w, firstDue);
      await w.waitForAutomationRun(ESTIMATION_ID, 45_000);
      await w.waitForOutput(COMPLETED_PATTERN, 45_000, "the first GitLab estimation sweep");
      const detail = diagnostics();

      // One sweep, one filtered issue search, one run per eligible issue.
      expect(w.logs.match(STARTED_PATTERN) ?? [], detail).toHaveLength(1);
      const searches = sweepSearches(tracker);
      expect(searches, detail).toHaveLength(1);
      expect(searches[0]!.params.search, detail).toBeUndefined();
      expect(
        [...searches[0]!.iids].sort((a, b) => a - b),
        detail,
      ).toEqual(matching);
      const runs = w.runRecords();
      expect(sortedKeys(runs), detail).toEqual(eligible);
      for (const run of runs) {
        expect(run.origin, detail).toBe("estimate");
        expect(run.automation_id, detail).toBe(ESTIMATION_ID);
        expect(run.status, detail).toBe("succeeded");
        expect(run.branch, detail).toBeNull();
        expect(run.pr_url, detail).toBeNull();
        expect(run.repo, detail).toBeNull();
      }
      expect(w.agentInvocations(), detail).toEqual([
        { mode: "estimate", automation: ESTIMATION_ID },
        { mode: "estimate", automation: ESTIMATION_ID },
      ]);
      expect(w.logs, detail).toContain("No story points field found — skipping field update");
      const cursor = scheduleRow(w);
      expect(cursor?.last_scheduled_at, detail).toBe(firstDue);
      expect(cursor?.next_due_at ?? 0, detail).toBeGreaterThan(Date.now());

      // Exactly one marked note per eligible issue and no other write.
      const noteIds = new Map<number, number>();
      for (const iid of [first.iid, second.iid]) {
        const notes = estimationNotes(tracker, iid);
        expect(notes, detail).toHaveLength(1);
        expect(tracker.notesOf(iid), detail).toHaveLength(1);
        expect(notes[0]!.body, detail).toContain("**Story Points:** 3");
        noteIds.set(iid, notes[0]!.id);
        const resultPath = join(w.env.DEVINTERN_OUTPUT_DIR, String(iid), "estimation-result.json");
        expect(JSON.parse(readFileSync(resultPath, "utf8")), detail).toMatchObject({
          storyPoints: 3,
        });
      }
      expect(trackerWrites(tracker).sort(), detail).toEqual(
        [`POST issues/${first.iid}/notes`, `POST issues/${second.iid}/notes`].sort(),
      );
      // Labels are untouched: estimation never transitions status.
      expect(tracker.labelsOf(first.iid), detail).toEqual([ESTIMATE_LABEL, KEEP]);
      expect(tracker.labelsOf(second.iid), detail).toEqual([ESTIMATE_LABEL]);

      // Decoys are never selected or written; the young issue is selected and skipped.
      for (const iid of untouchedIids) {
        expect(tracker.writesTo(iid), detail).toEqual([]);
        expect(tracker.notesOf(iid), detail).toEqual([]);
        expect(tracker.issue(iid).updated_at, detail).toBe(stamps.get(iid)!);
        expect(existsSync(join(w.env.DEVINTERN_OUTPUT_DIR, String(iid))), detail).toBe(false);
      }
      expect(w.logs, detail).toMatch(new RegExp(`Skipping ${young.iid} .*\\(< 24h\\)`));
      expect(w.logs, detail).not.toContain("already estimated and not updated since");
      await assertReadOnlyGit(w);

      // `worker runs --json` shows both estimation runs, attributed to the schedule.
      const listed = (await cliRunList(w)).runs as CliEstimationRun[];
      expect(
        listed
          .map((run) => [run.taskKey, run.origin, run.automationId, run.status])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        detail,
      ).toEqual(eligible.map((key) => [key, "estimate", ESTIMATION_ID, "succeeded"]));

      // Sweep 2: nothing changed. Re-queries GitLab, but no agent, run, or write.
      const writesAfterFirst = trackerWrites(tracker).length;
      const secondDue = Date.now() - 1_000;
      await restartDue(w, secondDue);
      await w.waitFor(
        "the second sweep to skip both unchanged GitLab issues",
        () =>
          eligible.every((key) =>
            w.logs.includes(`Skipping ${key} — already estimated and not updated since`),
          ) && w.logs.includes(COMPLETED_LINE)
            ? true
            : undefined,
        45_000,
      );
      const unchanged = diagnostics();
      expect(w.logs.match(STARTED_PATTERN) ?? [], unchanged).toHaveLength(1);
      expect(sweepSearches(tracker), unchanged).toHaveLength(2);
      expect(sortedKeys(w.runRecords()), unchanged).toEqual(eligible);
      expect(w.agentInvocations(), unchanged).toHaveLength(2);
      expect(trackerWrites(tracker), unchanged).toHaveLength(writesAfterFirst);
      for (const iid of [first.iid, second.iid]) {
        expect(
          estimationNotes(tracker, iid).map((note) => note.id),
          unchanged,
        ).toEqual([noteIds.get(iid)!]);
      }
      expect(w.logs, unchanged).toMatch(new RegExp(`Skipping ${young.iid} .*\\(< 24h\\)`));
      const secondCursor = scheduleRow(w);
      expect(secondCursor?.last_scheduled_at, unchanged).toBe(secondDue);
      expect(secondCursor?.next_due_at ?? 0, unchanged).toBeGreaterThan(Date.now());

      // Sweep 3: a human edits one issue; only that issue is re-estimated and
      // its existing note is rewritten in place.
      tracker.editIssue(first.iid, {
        description:
          "# Expand the greeting\n\nScope changed: also keep the greeting export stable.\n",
      });
      w.env.E2E_ESTIMATE_POINTS = "5";
      const writesBeforeEdit = trackerWrites(tracker).length;
      const thirdDue = Date.now() - 1_000;
      await restartDue(w, thirdDue);
      await w.waitForOutput(COMPLETED_PATTERN, 45_000, "the post-edit GitLab sweep");
      const reestimated = diagnostics();
      expect(w.logs.match(STARTED_PATTERN) ?? [], reestimated).toHaveLength(1);
      expect(sweepSearches(tracker), reestimated).toHaveLength(3);
      expect(w.logs, reestimated).toContain(
        `Skipping ${second.key} — already estimated and not updated since`,
      );
      expect(w.logs, reestimated).toContain(`Re-estimating ${first.key}`);
      expect(sortedKeys(w.runRecords()), reestimated).toEqual([...eligible, first.key].sort());
      expect(w.agentInvocations(), reestimated).toHaveLength(3);
      expect(trackerWrites(tracker).slice(writesBeforeEdit), reestimated).toEqual([
        `PUT issues/${first.iid}/notes/${noteIds.get(first.iid)}`,
      ]);
      const editedNotes = estimationNotes(tracker, first.iid);
      expect(
        editedNotes.map((note) => note.id),
        reestimated,
      ).toEqual([noteIds.get(first.iid)!]);
      expect(editedNotes[0]!.body, reestimated).toContain("**Story Points:** 5");
      expect(editedNotes[0]!.body, reestimated).not.toContain("**Story Points:** 3");
      const secondNotes = estimationNotes(tracker, second.iid);
      expect(
        secondNotes.map((note) => note.id),
        reestimated,
      ).toEqual([noteIds.get(second.iid)!]);
      expect(secondNotes[0]!.body, reestimated).toContain("**Story Points:** 3");
      for (const iid of untouchedIids) {
        expect(tracker.writesTo(iid), reestimated).toEqual([]);
        expect(tracker.notesOf(iid), reestimated).toEqual([]);
      }
      expect(scheduleRow(w)?.last_scheduled_at, reestimated).toBe(thirdDue);
      const relisted = (await cliRunList(w)).runs as CliEstimationRun[];
      expect(relisted, reestimated).toHaveLength(3);
      for (const run of relisted) {
        expect([run.origin, run.automationId, run.status], reestimated).toEqual([
          "estimate",
          ESTIMATION_ID,
          "succeeded",
        ]);
      }
      await assertReadOnlyGit(w);

      // Nothing outside the loopback fake was contacted, nothing went unrouted,
      // and the token never reached the worker log.
      expect(tracker.unexpectedRequests, reestimated).toEqual([]);
      expect(
        tracker.requests().every((request) => request.status !== 401),
        reestimated,
      ).toBe(true);
      expect(p.requests(), reestimated).toEqual([]);
      expect(w.logs.includes(tracker.token), "token leaked into the worker log").toBe(false);
      expect(
        w.logs.includes(encodeURIComponent(tracker.token)),
        "URL-encoded token leaked into the worker log",
      ).toBe(false);

      // Graceful stop.
      expect(w.running, reestimated).toBe(true);
      await w.stop();
      expect(w.running).toBe(false);
    } catch (error) {
      failure = error;
    } finally {
      const failures: CleanupFailure[] = [];
      const steps: Array<[string, () => Promise<void> | void]> = [
        ["worker fixture", () => worker?.dispose()],
        ["fake GitLab Issues server", () => tracker.cleanup()],
        ["recording proxy", () => proxy?.close()],
      ];
      for (const [resource, step] of steps) {
        try {
          await step();
        } catch (error) {
          failures.push({ resource, error });
        }
      }
      if (failures.length > 0) {
        if (failure) {
          console.error(
            redact(`Cleanup left residue: ${failures.map((entry) => entry.resource).join(", ")}`, [
              tracker.token,
            ]),
          );
        } else {
          try {
            throwCleanupFailures("GitLab scheduled estimation cleanup failed", failures);
          } catch (error) {
            failure = error;
          }
        }
      }
    }
    if (failure) throw failure;
  },
  // Four bounded worker starts (register, first due sweep, unchanged sweep, post-edit sweep).
  150_000,
);
