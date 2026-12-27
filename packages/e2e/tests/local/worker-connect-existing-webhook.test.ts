/**
 * `devintern worker connect trello|asana` run a second time on a connected
 * board or project, offline.
 *
 * The fake relay keeps one ingest URL per source, so the second run asks the
 * tracker for a webhook it already has, and the tracker fake refuses it.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { withConnectFixture } from "../../helpers/connect-fixture";
import type { ConnectProvider } from "../../helpers/connect-fixture";
import { FAKE_RELAY_WORKER_ID } from "../../helpers/fake-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { FakeAsanaTracker } from "../../providers/fake-asana";
import { FakeTrelloTracker } from "../../providers/fake-trello";

const cliTest = test.skipIf(!existsSync(cliPath));

interface Tracker extends ConnectProvider {
  /** Ids of the webhooks the tracker holds, each with the URL it delivers to. */
  webhooks(): Array<{ id: string; url: unknown }>;
  /** Status of every webhook creation the tracker received. */
  statuses(): number[];
  /** The `❌` line for the refused second creation. */
  refusal: string;
}

function trello(): Tracker {
  const apiKey = `e2e-trello-key-${crypto.randomUUID()}`;
  const apiToken = `e2e-trello-token/${crypto.randomUUID()}+=`;
  const fake = new FakeTrelloTracker({ apiKey, apiToken });
  fake.webhooks.refuseDuplicates = true;
  return {
    env: fake.environment(),
    secrets: [apiKey, apiToken],
    unexpectedRequests: fake.unexpectedRequests,
    persistentSources: true,
    webhooks: () =>
      fake.webhooks.requests.flatMap(({ id, callbackURL }) =>
        id ? [{ id, url: callbackURL }] : [],
      ),
    statuses: () => fake.webhooks.requests.map(({ status }) => status),
    refusal:
      "❌ Trello connect failed: Trello API error (400): A webhook with that callback, model, and token already exists",
    stop: () => fake.stop(),
  };
}

function asana(): Tracker {
  const apiToken = `e2e-asana-token/${crypto.randomUUID()}+=`;
  const fake = new FakeAsanaTracker({ apiToken });
  fake.webhooks.refuseDuplicates = true;
  return {
    env: fake.environment(),
    secrets: [apiToken],
    unexpectedRequests: fake.unexpectedRequests,
    persistentSources: true,
    webhooks: () =>
      fake.webhooks.requests.flatMap(({ gid, target }) => (gid ? [{ id: gid, url: target }] : [])),
    statuses: () => fake.webhooks.requests.map(({ status }) => status),
    refusal:
      '❌ Asana connect failed: Asana API error (403): {"errors":[{"message":"Duplicate webhook"}]}',
    stop: () => fake.stop(),
  };
}

for (const { target, create, created } of [
  { target: "trello", create: trello, created: 200 },
  { target: "asana", create: asana, created: 201 },
]) {
  cliTest(
    `worker connect ${target} a second time keeps the first webhook and reports the refusal`,
    () =>
      withConnectFixture(create(), async (fixture) => {
        const first = await fixture.connect(target);
        expect(first.exitCode, first.stderr).toBe(0);
        const { ingestUrl } = fixture.relay.sourceRegistrations[0]!;
        const webhooks = fixture.tracker.webhooks();
        expect(webhooks).toEqual([{ id: webhooks[0]!.id, url: ingestUrl }]);
        expect(first.stdout).toContain(`webhook registered (${webhooks[0]!.id})`);
        const paired = fixture.relayState();
        fixture.expectContained(first);

        const second = await fixture.connect(target);

        // Observed (unconfirmed intent): the working setup is reported as a failure.
        expect(second.exitCode).toBe(1);
        expect(second.stderr.split("\n").filter((line) => line.includes("❌"))).toEqual([
          fixture.tracker.refusal,
        ]);
        expect(second.stdout).not.toContain("✅");
        expect(fixture.tracker.statuses()).toEqual([created, expect.any(Number)]);
        expect(fixture.tracker.statuses()[1]).toBeGreaterThanOrEqual(400);
        expect(fixture.tracker.webhooks()).toEqual(webhooks);

        // The relay was asked again, answered the same URL, and still serves it.
        const registration = {
          source: target,
          team: null,
          workerId: FAKE_RELAY_WORKER_ID,
          ingestUrl,
        };
        expect(fixture.relay.sourceRegistrations).toEqual([registration, registration]);
        expect(fixture.relay.sourceSecret(ingestUrl)).toBeUndefined();
        expect(fixture.storedSources()).toEqual([{ source: target }]);
        expect(fixture.relayState().relayToken === paired.relayToken).toBe(true);
        const delivery = await fetch(String(webhooks[0]!.url), { method: "POST", body: "{}" });
        expect(delivery.status).toBe(200);
        fixture.expectContained(second);
      }),
    60_000,
  );
}
