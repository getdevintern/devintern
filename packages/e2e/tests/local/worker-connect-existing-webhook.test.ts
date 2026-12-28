/**
 * `devintern worker connect trello|asana|azure-devops` and `linear --api-key`
 * on a tracker that already has the DevIntern webhook, offline.
 *
 * The fake relay keeps one ingest URL per source, so every run after the first
 * finds the webhook of an earlier one. The Trello and Asana fakes refuse a
 * duplicate; the Linear and Azure DevOps fakes accept it.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { withConnectFixture } from "../../helpers/connect-fixture";
import type { ConnectFixture, ConnectProvider } from "../../helpers/connect-fixture";
import { FAKE_RELAY_WORKER_ID } from "../../helpers/fake-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { FakeAsanaTracker } from "../../providers/fake-asana";
import { FakeAzureDevOpsTracker } from "../../providers/fake-azure-devops";
import { FakeLinearTracker } from "../../providers/fake-linear";
import { FakeTrelloTracker } from "../../providers/fake-trello";

const cliTest = test.skipIf(!existsSync(cliPath));

interface Tracker extends ConnectProvider {
  /** Arguments of `worker connect`. */
  args: [string, ...string[]];
  /** What the success line calls the webhook. */
  subject: string;
  /** Ids of the webhooks the tracker holds. */
  ids(): string[];
  /** Webhook creations the tracker received. */
  creations(): number;
  /** Switch every webhook off, as the tracker does after repeated failures. */
  disable(): void;
  /** Whether every webhook the tracker holds is on. */
  allActive(): boolean;
  /** Add a second active webhook with the first one's URL; returns its id. */
  duplicate(): string;
  /** Whether a disabled webhook gets a new id when it is repaired. */
  replaces: boolean;
  /** Tracker-specific state to check after every successful run. */
  verify?(fixture: ConnectFixture<Tracker>): void;
}

function trello(): Tracker {
  const apiKey = `e2e-trello-key-${crypto.randomUUID()}`;
  const apiToken = `e2e-trello-token/${crypto.randomUUID()}+=`;
  const fake = new FakeTrelloTracker({ apiKey, apiToken });
  const { live, requests } = fake.webhooks;
  fake.webhooks.refuseDuplicates = true;
  return {
    args: ["trello"],
    subject: "Trello webhook",
    env: fake.environment(),
    secrets: [apiKey, apiToken],
    unexpectedRequests: fake.unexpectedRequests,
    persistentSources: true,
    ids: () => live.map(({ id }) => id),
    creations: () => requests.length,
    disable: () => live.forEach((webhook) => (webhook.active = false)),
    allActive: () => live.every(({ active }) => active),
    duplicate: () => live[live.push({ ...live[0]!, id: "e2e-duplicate" }) - 1]!.id,
    replaces: false,
    stop: () => fake.stop(),
  };
}

function asana(): Tracker {
  const apiToken = `e2e-asana-token/${crypto.randomUUID()}+=`;
  const fake = new FakeAsanaTracker({ apiToken });
  const { live, requests } = fake.webhooks;
  fake.webhooks.refuseDuplicates = true;
  return {
    args: ["asana"],
    subject: "Asana webhook",
    env: fake.environment(),
    secrets: [apiToken],
    unexpectedRequests: fake.unexpectedRequests,
    persistentSources: true,
    ids: () => live.map(({ gid }) => gid),
    creations: () => requests.length,
    disable: () => live.forEach((webhook) => (webhook.active = false)),
    allActive: () => live.every(({ active }) => active),
    duplicate: () => live[live.push({ ...live[0]!, gid: "e2e-duplicate" }) - 1]!.gid,
    replaces: true,
    stop: () => fake.stop(),
  };
}

function linear(): Tracker {
  const apiKey = `lin_api_e2e/${crypto.randomUUID()}+=`;
  const fake = new FakeLinearTracker({ apiKey });
  const { live, requests } = fake.webhooks;
  const secrets = [apiKey];
  return {
    args: ["linear", "--api-key"],
    subject: "Linear webhook",
    env: fake.environment(),
    secrets,
    unexpectedRequests: fake.unexpectedOperations,
    persistentSources: true,
    ids: () => live.map(({ id }) => id),
    creations: () => requests.length,
    disable: () => live.forEach((webhook) => (webhook.enabled = false)),
    allActive: () => live.every(({ enabled }) => enabled),
    duplicate: () => live[live.push({ ...live[0]!, id: "e2e-duplicate" }) - 1]!.id,
    replaces: false,
    verify({ relay }) {
      // Every run gives the relay a new secret; the webhook must sign with it.
      const secret = relay.sourceSecret(live[0]!.url) ?? "";
      expect(secrets.includes(secret)).toBe(false);
      secrets.push(secret);
      expect(live[0]!.secret === secret).toBe(true);
    },
    stop: () => fake.stop(),
  };
}

function azureDevOps() {
  const pat = `e2e-azure-pat/${crypto.randomUUID()}+=`;
  const fake = new FakeAzureDevOpsTracker({ pat });
  const { live, requests } = fake.hooks;
  return {
    fake,
    args: ["azure-devops"] as [string],
    subject: "Azure DevOps service hooks",
    env: { ...fake.environment(), E2E_AZURE_DEVOPS_ORIGIN: new URL(fake.url).origin },
    secrets: [pat, Buffer.from(`:${pat}`).toString("base64")],
    unexpectedRequests: fake.unexpectedRequests,
    persistentSources: true,
    ids: () => live.map(({ id }) => id),
    creations: () => requests.length,
    disable: () => live.forEach((subscription) => (subscription.status = "disabledBySystem")),
    allActive: () => live.every(({ status }) => status === "enabled"),
    duplicate: () => live[live.push({ ...live[0]!, id: "e2e-duplicate" }) - 1]!.id,
    replaces: true,
    stop: () => fake.stop(),
  } satisfies Tracker & Record<string, unknown>;
}

/** Run connect, which must succeed; returns its stdout. */
async function connect(fixture: ConnectFixture<Tracker>): Promise<string> {
  const result = await fixture.connect(...fixture.tracker.args);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stderr).not.toContain("❌");
  fixture.tracker.verify?.(fixture);
  fixture.expectContained(result);
  return result.stdout;
}

for (const create of [trello, asana, linear, azureDevOps] as Array<() => Tracker>) {
  const name = create.name;

  cliTest(
    `worker connect (${name}) a second time keeps the existing webhook`,
    () =>
      withConnectFixture(create(), async (fixture) => {
        const { tracker, relay } = fixture;
        const first = await connect(fixture);
        const ids = tracker.ids();
        const creations = tracker.creations();
        expect(first).toContain(`✅ ${tracker.subject} registered (${ids.join(", ")}); `);
        const { ingestUrl, source } = relay.sourceRegistrations[0]!;
        const paired = fixture.relayState();

        const second = await connect(fixture);

        expect(second).toContain(`✅ ${tracker.subject} already registered (${ids.join(", ")}); `);
        expect(second).not.toContain("Duplicates");
        expect(tracker.ids()).toEqual(ids);
        expect(tracker.creations()).toBe(creations);

        // The relay was asked again, answered the same URL, and still serves it.
        const registration = { source, team: null, workerId: FAKE_RELAY_WORKER_ID, ingestUrl };
        expect(relay.sourceRegistrations).toEqual([registration, registration]);
        expect(fixture.storedSources()).toEqual([{ source }]);
        expect(fixture.relayState().relayToken === paired.relayToken).toBe(true);
        const delivery = await fetch(ingestUrl, { method: "POST", body: "{}" });
        expect(delivery.status).toBe(200);
      }),
    60_000,
  );

  cliTest(
    `worker connect (${name}) repairs a disabled webhook, and names duplicates without deleting them`,
    () =>
      withConnectFixture(create(), async (fixture) => {
        const { tracker } = fixture;
        await connect(fixture);
        const ids = tracker.ids();
        tracker.disable();

        const repaired = await connect(fixture);

        const now = tracker.ids();
        expect(repaired).toContain(`✅ ${tracker.subject} repaired (${now.join(", ")}); `);
        expect(now).toHaveLength(ids.length);
        expect(now.some((id) => ids.includes(id))).toBe(!tracker.replaces);
        expect(tracker.allActive()).toBe(true);

        const extra = tracker.duplicate();
        const again = await connect(fixture);

        expect(again).toContain(`✅ ${tracker.subject} already registered (${now.join(", ")}); `);
        expect(again).toContain(
          `⚠️  Duplicates that deliver to the same URL: ${extra}. Delete them`,
        );
        expect(tracker.ids()).toEqual([...now, extra]);
      }),
    60_000,
  );
}

cliTest(
  "worker connect azure-devops after a half-failed run adds only the missing subscription",
  () => {
    const tracker = azureDevOps();
    return withConnectFixture<Tracker>(tracker, async (fixture) => {
      tracker.fake.hooks.reject("workitem.updated", "scripted denial");
      const failed = await fixture.connect("azure-devops");
      expect(failed.exitCode).toBe(1);
      const [kept] = tracker.ids();
      tracker.fake.hooks.accept();

      const stdout = await connect(fixture);

      expect(tracker.fake.hooks.live.map(({ eventType }) => eventType)).toEqual([
        "workitem.created",
        "workitem.updated",
      ]);
      expect(tracker.ids()[0]).toBe(kept!);
      expect(stdout).toContain(`repaired (${tracker.ids().join(", ")})`);
    });
  },
  60_000,
);
