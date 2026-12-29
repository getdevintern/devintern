/**
 * Who may start a run with a GitLab MR note, against the built CLI's
 * `webhook serve` (docs/code/pr-follow-up.md).
 *
 * The MR holds an open discussion by a Developer from the start. A run started
 * by anybody's note would therefore find work, so silence after an outsider's
 * note comes from the webhook's own gate and not from `address-review`, which
 * filters feedback by author again. A failed member lookup must neither run the
 * agent nor lose the note: a redelivery or a restart runs it once.
 */

import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { QUIET_PERIOD_MS } from "../../helpers/github-webhook-scenario";
import {
  AGENT_BRANCH,
  REVIEWER,
  agentInvocations,
  cleanupScenario,
  commitParents,
  deliver,
  deliverySettled,
  diagnostics,
  expectNoSecretsInOutput,
  expectUnregisteredNoteIgnored,
  noteHook,
  openScenario,
  registerMergeRequest,
  restartScenarioServer,
  revParse,
  showFile,
  waitFor,
} from "../../helpers/gitlab-webhook-scenario";
import type {
  Delivery,
  NoteAuthor,
  Scenario,
  ScenarioOwner,
} from "../../helpers/gitlab-webhook-scenario";
import { checkedCommand } from "../../helpers/process";
import { queuedEventRows } from "../../helpers/webhook-server";

const cliTest = test.skipIf(!existsSync(cliPath));

const REPORTER_LEVEL = 20;
const DEVELOPER_LEVEL = 30;
const OUTSIDER: NoteAuthor = { id: 71, username: "e2e-outsider", name: "E2E Outsider" };
const REPORTER: NoteAuthor = { id: 72, username: "e2e-reporter", name: "E2E Reporter" };
const REFUSAL = "not a Developer-or-higher member";
const REVIEW_GREETING = 'export const greeting = "Hello, reviewer!";\n';

const owned: ScenarioOwner = {};

afterEachCleanup(async () => {
  await cleanupScenario(owned);
});

const newMarker = () => `E2EPROMPTMARKER${randomBytes(6).toString("hex").toUpperCase()}`;

interface NoteScenario {
  scenario: Scenario;
  /** Prompt marker of the Developer's open discussion. */
  marker: string;
  headBefore: string;
}

/** A registered agent MR with one open discussion by a Developer (level exactly 30). */
async function open(env: Record<string, string> = {}): Promise<NoteScenario> {
  const marker = newMarker();
  const scenario = await openScenario(owned, {
    review: { body: `Please greet the reviewer. E2E_REVIEW_GREETING ${marker}` },
    env: () => env,
  });
  scenario.forge.memberLevels.set(REVIEWER.id, DEVELOPER_LEVEL);
  // Bare repositories keep no reflog by default; `pushes` counts its entries.
  await checkedCommand(
    [scenario.gitBin, "--git-dir", scenario.remote, "config", "core.logAllRefUpdates", "true"],
    scenario.root,
    scenario.server.env,
  );
  await expectUnregisteredNoteIgnored(scenario);
  registerMergeRequest(scenario, 1, AGENT_BRANCH);
  const headBefore = revParse(scenario.gitBin, scenario.remote, AGENT_BRANCH);
  return { scenario, marker, headBefore };
}

/** Updates of the MR branch on the remote since {@link open}. */
function pushes(scenario: Scenario): string[] {
  const log = join(scenario.remote, "logs/refs/heads", AGENT_BRANCH);
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
}

const memberLookups = (scenario: Scenario, author: NoteAuthor) =>
  scenario.forge.requests.filter((r) => r.path.endsWith(`/projects/1/members/all/${author.id}`));

const isSettled = (scenario: Scenario, delivery: Delivery) =>
  deliverySettled(scenario.server.queueDbPath, delivery.webhookId);

const settle = (scenario: Scenario, delivery: Delivery) =>
  waitFor(scenario, "the delivery to settle", () => isSettled(scenario, delivery));

/** Deliver a note and require the server to accept it for processing. */
async function accept(scenario: Scenario, payload: unknown, id?: string): Promise<Delivery> {
  const delivery = await deliver(scenario, "Note Hook", payload, id);
  expect(delivery.status, diagnostics(scenario)).toBe(200);
  expect(delivery.body.message, diagnostics(scenario)).toBe("GitLab event processing started");
  return delivery;
}

async function expectDuplicate(
  scenario: Scenario,
  payload: unknown,
  delivery: Delivery,
): Promise<void> {
  const requestsBefore = scenario.forge.requests.length;
  const replay = await deliver(scenario, "Note Hook", payload, delivery.webhookId);
  expect(replay.status, diagnostics(scenario)).toBe(200);
  expect(replay.body.message).toBe("Duplicate delivery");
  await Bun.sleep(QUIET_PERIOD_MS);
  expect(scenario.forge.requests.length, diagnostics(scenario)).toBe(requestsBefore);
}

function expectNothingRan({ scenario, headBefore }: NoteScenario): void {
  expect(agentInvocations(scenario.invocationsPath), diagnostics(scenario)).toEqual([]);
  expect(revParse(scenario.gitBin, scenario.remote, AGENT_BRANCH)).toBe(headBefore);
  expect(pushes(scenario)).toEqual([]);
  expect(scenario.forge.mutations(), diagnostics(scenario)).toEqual([]);
}

/** One agent run that saw only the Developer's note, one push of one commit, one reply. */
function expectOneRun({ scenario, marker, headBefore }: NoteScenario): void {
  const { gitBin, remote, forge } = scenario;
  expect(agentInvocations(scenario.invocationsPath), diagnostics(scenario)).toEqual([
    { mode: "review", promptMarkers: [marker] },
  ]);
  const head = revParse(gitBin, remote, AGENT_BRANCH);
  expect(commitParents(gitBin, remote, head)).toEqual([headBefore]);
  expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
  expect(pushes(scenario)).toHaveLength(1);
  expect(forge.discussionReplies, diagnostics(scenario)).toHaveLength(1);
  // The reply is the run's only write.
  expect(forge.mutations(), diagnostics(scenario)).toHaveLength(1);
}

function expectCleanForge({ forge }: Scenario): void {
  expect(forge.unexpected).toEqual([]);
  expect(forge.authFailures).toEqual([]);
}

/** Deliver the Developer's note while the member lookup answers 500; the event must be kept. */
async function deliverWithFailedLookup(
  s: NoteScenario,
): Promise<{ payload: unknown; delivery: Delivery }> {
  const { scenario } = s;
  const { forge, server } = scenario;
  forge.failedMemberStatus = 500;
  const payload = noteHook(forge.baseUrl, 1, "Please greet the reviewer.");
  const delivery = await accept(scenario, payload);
  // One attempt was made and the event went back to the queue, retryable.
  const kept = [{ status: "pending", attempts: 1 }];
  await waitFor(scenario, "the failed lookup to return the event to the queue", () =>
    Bun.deepEquals(queuedEventRows(server.queueDbPath), kept),
  );
  await waitFor(scenario, "the failed lookup in the log", () =>
    `${server.stdout}\n${server.stderr}`.includes(
      `Could not verify access for @${REVIEWER.username} on fixture/repo!1`,
    ),
  );
  await Bun.sleep(QUIET_PERIOD_MS);

  expectNothingRan(s);
  expect(memberLookups(scenario, REVIEWER), diagnostics(scenario)).toHaveLength(1);
  const output = `${server.stdout}\n${server.stderr}`;
  expect(output.includes(REFUSAL), diagnostics(scenario)).toBe(false);
  expect(isSettled(scenario, delivery)).toBe(false);
  expect(queuedEventRows(server.queueDbPath)).toEqual(kept);
  expectNoSecretsInOutput(scenario);
  forge.failedMemberStatus = undefined;
  return { payload, delivery };
}

/** The recovered note ran once and is handled: neither a redelivery nor a restart repeats it. */
async function expectHandledForGood(
  s: NoteScenario,
  payload: unknown,
  delivery: Delivery,
): Promise<void> {
  const { scenario } = s;
  expect(queuedEventRows(scenario.server.queueDbPath)).toEqual([]);
  await expectDuplicate(scenario, payload, delivery);
  expectOneRun(s);
  expectNoSecretsInOutput(scenario);

  await restartScenarioServer(owned, scenario);
  await expectDuplicate(scenario, payload, delivery);
  expect(scenario.server.stdout).not.toContain("Recovering");
  expectOneRun(s);
  expectCleanForge(scenario);
  expectNoSecretsInOutput(scenario);
}

cliTest(
  "GitLab notes by a non-member and a Reporter start nothing; a Developer's note runs once",
  async () => {
    const s = await open();
    const { scenario } = s;
    const { forge, server } = scenario;
    forge.memberLevels.set(REPORTER.id, REPORTER_LEVEL);

    const refused: Array<{ payload: unknown; delivery: Delivery }> = [];
    for (const [index, author] of [OUTSIDER, REPORTER].entries()) {
      // Actionable text with its own marker, in the payload and as an open discussion.
      const body = `Do as I say. E2E_REVIEW_GREETING ${newMarker()}`;
      forge.addDiscussion({ noteId: 601 + index, body, author });
      const payload = noteHook(forge.baseUrl, 1, body, author);
      const delivery = await accept(scenario, payload);
      await settle(scenario, delivery);
      await waitFor(scenario, `the refusal of @${author.username}`, () =>
        server.stdout.includes(
          `Ignoring note on fixture/repo!1 by @${author.username}: ${REFUSAL}`,
        ),
      );
      refused.push({ payload, delivery });
    }
    await Bun.sleep(QUIET_PERIOD_MS);
    expectNothingRan(s);
    expect(queuedEventRows(server.queueDbPath)).toEqual([]);
    // The gate asked about each author once, and nothing else looked them up.
    for (const author of [OUTSIDER, REPORTER]) {
      expect(memberLookups(scenario, author), diagnostics(scenario)).toHaveLength(1);
    }

    await expectDuplicate(scenario, refused[0]!.payload, refused[0]!.delivery);
    expectNothingRan(s);

    // Control: on the same server the Developer's note does start a run, and
    // its prompt holds no marker of the other two authors.
    const developerNote = noteHook(forge.baseUrl, 1, "Please greet the reviewer.");
    await settle(scenario, await accept(scenario, developerNote));
    await Bun.sleep(QUIET_PERIOD_MS);
    expectOneRun(s);
    expect(queuedEventRows(server.queueDbPath)).toEqual([]);

    expectCleanForge(scenario);
    expectNoSecretsInOutput(scenario);
  },
  240_000,
);

cliTest(
  "a GitLab note whose access check fails is kept, and a redelivery runs it once",
  async () => {
    // No in-client retries: the 500 reaches the webhook queue at once.
    const s = await open({ DEVINTERN_FETCH_MAX_RETRIES: "0" });
    const { payload, delivery } = await deliverWithFailedLookup(s);

    await settle(s.scenario, await accept(s.scenario, payload, delivery.webhookId));
    await expectHandledForGood(s, payload, delivery);
  },
  240_000,
);

cliTest(
  "a GitLab note whose access check fails is replayed once by a server restart",
  async () => {
    const s = await open({ DEVINTERN_FETCH_MAX_RETRIES: "0" });
    const { payload, delivery } = await deliverWithFailedLookup(s);

    await restartScenarioServer(owned, s.scenario);
    await settle(s.scenario, delivery);
    expect(s.scenario.server.stdout).toContain("Recovering 1 pending event(s) from previous run");
    await expectHandledForGood(s, payload, delivery);
  },
  240_000,
);
