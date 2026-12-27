/**
 * Daily digest with more items than it lists, and a digest whose send fails
 * and is retried, through the real built `devintern worker`.
 *
 * Items are raised at real time; then `ClockedNotifyWorker` moves the daemon's
 * clock past `digest_time`, and later past the 15-minute retry delay.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import {
  HOUR_MS,
  clockedNotifyWorker,
  disposeClockedNotifyWorker,
} from "../../helpers/clocked-notify-worker";
import { NOTIFY_DASHBOARD_URL } from "../../helpers/notification-delivery";
import { cliPath } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const MINUTE_MS = 60_000;
/** Past `DIGEST_RETRY_MS` (15 minutes), the wait after a failed digest. */
const RETRY_GAP_MS = 16 * MINUTE_MS;

interface DigestPayload {
  type: string;
  digest: {
    since: string;
    total: number;
    countsByKind: Array<{ kind: string; count: number }>;
    top: Array<{ dashboardUrl: string }>;
  };
}

afterEachCleanup(disposeClockedNotifyWorker);

const digestOf = (body: string) => (JSON.parse(body) as DigestPayload).digest;

cliTest(
  "a digest names five items and counts the rest, and one that failed is sent later, once and complete",
  async () => {
    // 11 to 12 hours ahead, so nothing here happens around digest time.
    const digestAt = Math.floor(Date.now() / HOUR_MS) * HOUR_MS + 12 * HOUR_MS;
    const digest = [
      'kinds = ["work_spawned"]',
      `digest_time = "${new Date(digestAt).toISOString().slice(11, 16)}"`,
    ];
    const h = await clockedNotifyWorker({
      top: ['timezone = "Etc/GMT"'],
      slack: digest,
      webhook: digest,
    });
    const { worker } = h;
    await h.startWithFinishedRun();
    const opened = h.channel("webhook");
    const windowStart = opened?.last_digest_at;
    expect(windowStart, h.detail()).toBeNumber();

    // Each delegated task raises one normal-severity `work_spawned` for its
    // parent run. The agent gate stays closed, so the tasks never settle.
    worker.env.E2E_AGENT_GATE = join(worker.root, "never-opened");
    const delegate = async (parentRunId: number) => {
      const added = await worker.runAdd([
        "--repo",
        worker.repoName,
        "--title",
        `Follow-up of ${parentRunId}`,
        "--body",
        "Held",
        "--parent-run",
        String(parentRunId),
        "--json",
      ]);
      expect(added.exitCode, added.stderr).toBe(0);
    };
    let parents: number[] = [];
    await h.restart(async () => {
      const at = Date.now() - HOUR_MS;
      worker.insertFinishedRuns(
        Array.from({ length: 8 }, () => ({ startedAt: at, finishedAt: at + 1_000 })),
      );
      parents = worker
        .runRecords()
        .slice(-8)
        .map(({ id }) => id);
      for (const parent of parents.slice(0, 7)) await delegate(parent);
    });
    expect(h.hooks(), h.detail()).toEqual([]);
    expect(h.slackTexts(), h.detail()).toEqual([]);

    h.respondToHook(500);
    await h.moveClockTo(digestAt + 5 * MINUTE_MS);
    const slack = h.slackTexts();
    expect(slack, h.detail()).toHaveLength(1);
    const lines = slack[0]!.split("\n");
    expect(lines.slice(0, 2)).toEqual(["*DevIntern daily digest: 7 items*", "work spawned: 7"]);
    expect(lines.filter((line) => line.startsWith("• "))).toHaveLength(5);
    expect(lines.slice(-2)).toEqual([
      "…and 2 more",
      `<${NOTIFY_DASHBOARD_URL}/#/inbox|Open the inbox>`,
    ]);
    expect(
      h.hooks().map(({ status }) => status),
      h.detail(),
    ).toEqual([500, 500, 500]);
    expect(worker.logs).toContain(
      "webhook delivery of daily digest failed: webhook answered HTTP 500",
    );
    // The window is still open: nothing about the digest was recorded.
    expect(h.channel("webhook"), h.detail()).toEqual(opened);

    // One more item during the outage, then the receiver recovers.
    await delegate(parents[7]!);
    h.respondToHook(200);
    await h.moveClockTo(digestAt + 5 * MINUTE_MS + RETRY_GAP_MS);
    await h.moveClockTo(digestAt + 5 * MINUTE_MS + 3 * RETRY_GAP_MS);
    await h.laterTicks(1);
    expect(
      h.hooks().map(({ status }) => status),
      h.detail(),
    ).toEqual([500, 500, 500, 200]);
    const sent = digestOf(h.hooks()[3]!.body);
    expect(sent, h.detail()).toMatchObject({
      total: 8,
      countsByKind: [{ kind: "work_spawned", count: 8 }],
    });
    expect(Date.parse(sent.since), h.detail()).toBe(windowStart!);
    // Equal counts, so the newest five are listed.
    expect(
      sent.top.map((item) => item.dashboardUrl),
      h.detail(),
    ).toEqual(
      parents
        .slice(-5)
        .reverse()
        .map((id) => `${NOTIFY_DASHBOARD_URL}/#/runs/${id}`),
    );
    expect(h.slackTexts(), h.detail()).toHaveLength(1);
    expect(h.violations()).toEqual([]);
    // A graceful stop would wait for the held task.
    await worker.stop(1_000);
  },
  240_000,
);
