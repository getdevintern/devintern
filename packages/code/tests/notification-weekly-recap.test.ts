import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  desktopCommand,
  slackPayload,
  webhookPayload,
} from "../src/lib/notifications/delivery/channels";
import type { ChannelDeps } from "../src/lib/notifications/delivery/channels";
import { parseNotificationsSection } from "../src/lib/notifications/delivery/config";
import type {
  NotificationChannelConfig,
  NotificationsSettings,
} from "../src/lib/notifications/delivery/config";
import { NotificationDispatcher } from "../src/lib/notifications/delivery/dispatcher";
import { buildWeeklyRecap, recapText } from "../src/lib/notifications/delivery/recap";
import type { WeeklyRecapMessage } from "../src/lib/notifications/delivery/recap";
import { recapStatsReader } from "../src/lib/notifications/delivery/recap-stats";
import { initDeliverySchema } from "../src/lib/notifications/delivery/state";
import type { DashboardStats } from "../src/lib/observability/dashboard-stats";
import type { RunActivityCell } from "../src/lib/state/run-activity";
import { RunStore } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";

const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const BASE = "http://localhost:4400";

/** Minimal stats: only the fields the recap reads. */
function stats(
  shipped: { mergedPrs?: number; autoMerged?: number; automationRuns?: number; team?: number },
  cells: Array<Pick<RunActivityCell, "weekday" | "hour" | "busyMs">> = [],
): DashboardStats {
  const mergedPrs = shipped.mergedPrs ?? 0;
  const automationRuns = shipped.automationRuns ?? 0;
  const team = shipped.team ?? 0;
  return {
    mergedPrs,
    activity: {
      timezone: "UTC",
      cells: cells.map((cell) => ({ origin: "tracker", starts: 1, ...cell })),
    },
    shipped: {
      total: mergedPrs + automationRuns + team,
      mergedPrs,
      autoMerged: shipped.autoMerged ?? 0,
      teamPrsAutoMerged: team,
      automationRuns,
      perWeek: [],
    },
  } as unknown as DashboardStats;
}

/** 40 h of agent time, 25.2 h (63%) of it outside Mon–Fri 09–18. */
function fortyHours(): Array<Pick<RunActivityCell, "weekday" | "hour" | "busyMs">> {
  return [
    { weekday: 1, hour: 10, busyMs: 14.8 * HOUR }, // Tuesday 10:00: working hours
    { weekday: 2, hour: 22, busyMs: 15.2 * HOUR }, // Wednesday night: offline
    { weekday: 5, hour: 11, busyMs: 10 * HOUR }, // Saturday: offline
  ];
}

const WINDOW = { since: 0, until: 7 * 24 * HOUR };

function recap(input: DashboardStats): WeeklyRecapMessage {
  const message = buildWeeklyRecap(input, WINDOW, BASE);
  if (!message) throw new Error("expected a recap");
  return message;
}

describe("weekly_recap config", () => {
  function parse(table: Record<string, unknown>) {
    const errors: string[] = [];
    return { settings: parseNotificationsSection(table, errors), errors };
  }

  test("off by default, on per channel", () => {
    const { settings, errors } = parse({ slack: { weekly_recap: true }, desktop: {} });
    expect(errors).toEqual([]);
    const byType = Object.fromEntries(settings.channels.map((c) => [c.type, c]));
    expect(byType.desktop?.weeklyRecap).toBeUndefined();
    expect(byType.slack?.weeklyRecap).toBe(true);
    expect(parse({ webhook: { weekly_recap: false } }).settings.channels[0]?.weeklyRecap).toBe(
      undefined,
    );
  });

  test("rejects a non-boolean", () => {
    expect(parse({ desktop: { weekly_recap: "yes" } }).errors).toEqual([
      "[notifications.desktop].weekly_recap must be a boolean.",
    ]);
  });
});

describe("weekly recap content", () => {
  test("the full sentence", () => {
    const message = recap(
      stats({ mergedPrs: 31, autoMerged: 18, automationRuns: 12 }, fortyHours()),
    );
    expect(message.text).toBe(
      "Last week your AI intern got 31 PRs merged (18 it merged itself) and ran 12 automations. " +
        "40h of agent time, 63% of it while you were offline.",
    );
    expect(message.agentTimeMs).toBe(40 * HOUR);
    expect(message.offlineTimeMs).toBeCloseTo(25.2 * HOUR);
    expect(message.shareCard).toBe("agent-time");
    expect(message.shareUrl).toBe(`${BASE}/#/stats?share=agent-time&window=7d`);
  });

  test("zero parts are left out", () => {
    const base = {
      mergedPrs: 0,
      autoMerged: 0,
      automationRuns: 0,
      agentTimeMs: 0,
      offlineShare: 0,
    };
    expect(recapText({ ...base, mergedPrs: 1 })).toBe("Last week your AI intern got 1 PR merged.");
    expect(recapText({ ...base, automationRuns: 1 })).toBe(
      "Last week your AI intern ran 1 automation.",
    );
    expect(recapText({ ...base, mergedPrs: 3, agentTimeMs: 5 * HOUR })).toBe(
      "Last week your AI intern got 3 PRs merged. 5h of agent time.",
    );
    expect(recapText({ ...base, agentTimeMs: 2 * HOUR, offlineShare: 0.5 })).toBe(
      "Last week your AI intern put in 2h of agent time, 50% of it while you were offline.",
    );
    expect(recapText({ ...base, automationRuns: 2, agentTimeMs: 20 * MINUTE })).toBe(
      "Last week your AI intern ran 2 automations. 20m of agent time.",
    );
  });

  test("a quiet week has no recap", () => {
    expect(buildWeeklyRecap(stats({}, []), WINDOW, BASE)).toBeNull();
    expect(
      buildWeeklyRecap(stats({}, [{ weekday: 0, hour: 3, busyMs: 59 * MINUTE }]), WINDOW, BASE),
    ).toBeNull();
    // An hour of agent time alone is enough.
    expect(
      buildWeeklyRecap(stats({}, [{ weekday: 0, hour: 3, busyMs: HOUR }]), WINDOW, BASE)?.text,
    ).toBe("Last week your AI intern put in 1h of agent time, 100% of it while you were offline.");
  });

  test("links the shipped card unless most agent time was offline", () => {
    const working = [{ weekday: 0, hour: 10, busyMs: 3 * HOUR }];
    expect(recap(stats({ mergedPrs: 2 }, working)).shareCard).toBe("shipped");
    expect(recap(stats({ mergedPrs: 2 })).shareUrl).toBe(`${BASE}/#/stats?share=shipped&window=7d`);
    // Nothing shipped: the agent-time card is the only one with something to say.
    expect(recap(stats({}, working)).shareCard).toBe("agent-time");
  });

  test("totals only: no repository or ticket names anywhere", () => {
    const message = recap(stats({ mergedPrs: 4, team: 2 }, fortyHours()));
    const everything = JSON.stringify([
      message,
      slackPayload(message),
      webhookPayload(message),
      desktopCommand(message, "linux"),
    ]);
    expect(everything).not.toMatch(/acme|repo|ticket/i);
  });
});

describe("weekly recap payloads", () => {
  const message = (): WeeklyRecapMessage =>
    recap(stats({ mergedPrs: 31, autoMerged: 18, automationRuns: 12, team: 3 }, fortyHours()));

  test("Slack: a headline plus one line with the share link", () => {
    const lines = slackPayload(message()).text.split("\n");
    expect(lines).toEqual([
      "*DevIntern weekly recap*",
      "Last week your AI intern got 31 PRs merged (18 it merged itself) and ran 12 automations. " +
        "40h of agent time, 63% of it while you were offline. " +
        `<${BASE}/#/stats?share=agent-time&window=7d|Share your week>`,
    ]);
  });

  test("webhook: structured numbers alongside the text", () => {
    expect(webhookPayload(message())).toEqual({
      source: "devintern",
      version: 1,
      type: "weekly_recap",
      recap: {
        since: new Date(WINDOW.since).toISOString(),
        until: new Date(WINDOW.until).toISOString(),
        text: message().text,
        mergedPrs: 31,
        autoMerged: 18,
        teamPrsAutoMerged: 3,
        automationRuns: 12,
        agentTimeMs: 40 * HOUR,
        offlineTimeMs: message().offlineTimeMs,
        offlineShare: 0.63,
        shareCard: "agent-time",
        shareUrl: `${BASE}/#/stats?share=agent-time&window=7d`,
      },
    });
  });

  test("desktop: headline as title, sentence and link as body", () => {
    const argv = desktopCommand(message(), "linux");
    expect(argv?.slice(0, 3)).toEqual(["notify-send", "--app-name=DevIntern", "--urgency=normal"]);
    expect(argv?.at(-2)).toBe("DevIntern weekly recap");
    expect(argv?.at(-1)).toBe(`${message().text}\n${BASE}/#/stats?share=agent-time&window=7d`);
    const mac = desktopCommand(message(), "darwin");
    expect(mac?.[2]).toContain('subtitle "DevIntern weekly recap"');
  });
});

describe("weekly recap scheduling", () => {
  let dir: string;
  let db: Database;
  let clock: number;
  let settings: NotificationsSettings;
  let sent: Array<Record<string, unknown>>;
  let current: DashboardStats;
  let reads: string[];
  let fail: boolean;

  const deps: ChannelDeps = {
    env: {},
    fetch: async (_url, init) => {
      if (fail) throw new TypeError("network down");
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response("ok", { status: 200 });
    },
    platform: "linux",
    which: () => null,
    run: async () => ({ exitCode: 0, stderr: "" }),
    sleep: async () => {},
    retryDelaysMs: [],
  };

  function webhook(overrides: Partial<NotificationChannelConfig> = {}): NotificationChannelConfig {
    return {
      type: "webhook",
      minSeverity: "high",
      excludeKinds: [],
      rateLimitMinutes: 60,
      notifyResolved: false,
      url: "https://hooks.example.com/devintern",
      weeklyRecap: true,
      ...overrides,
    };
  }

  function dispatcher(): NotificationDispatcher {
    return new NotificationDispatcher(db, {
      config: () => ({
        workspace: { dashboardPort: 4400 } as never,
        dashboard: {
          allowedOrigins: [],
          tailscaleAutodetect: true,
          access: { read: ["*"], act: ["*"], admin: [], pageChatLevel: "admin" as const },
        },
        notifications: settings,
      }),
      deps,
      now: () => clock,
      log: { info: () => {}, warn: () => {} },
      recapStats: (_windowMs, timeZone) => {
        reads.push(timeZone);
        return current;
      },
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "notification-recap-"));
    db = new Database(join(dir, "queue.db"));
    // Monday 2026-11-30, 08:00 UTC.
    clock = Date.UTC(2026, 10, 30, 8, 0);
    expect(new Date(clock).getUTCDay()).toBe(1);
    settings = { timezone: "UTC", channels: [webhook()] };
    sent = [];
    current = stats({ mergedPrs: 5, autoMerged: 2 }, fortyHours());
    reads = [];
    fail = false;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("fires once on Monday after 09:00, never before", async () => {
    const d = dispatcher();
    expect((await d.tick()).recaps).toBe(0);
    expect(reads).toEqual([]);
    clock = Date.UTC(2026, 10, 30, 9, 0);
    expect((await d.tick()).recaps).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "weekly_recap",
      recap: {
        mergedPrs: 5,
        autoMerged: 2,
        shareUrl: `${BASE}/#/stats?share=agent-time&window=7d`,
      },
    });
    clock += HOUR;
    expect((await d.tick()).recaps).toBe(0);
    // Rest of the week: nothing.
    for (let day = 1; day < 7; day++) {
      clock = Date.UTC(2026, 10, 30 + day, 12, 0);
      expect((await d.tick()).recaps).toBe(0);
    }
    // Next Monday: the next recap.
    clock = Date.UTC(2026, 11, 7, 9, 30);
    expect((await d.tick()).recaps).toBe(1);
    expect(sent).toHaveLength(2);
  });

  test("uses digest_time when the channel sets one", async () => {
    settings = {
      timezone: "UTC",
      channels: [webhook({ digestTime: { spec: "13:00", minutes: 13 * 60 } })],
    };
    const d = dispatcher();
    clock = Date.UTC(2026, 10, 30, 12, 59);
    expect((await d.tick()).recaps).toBe(0);
    clock = Date.UTC(2026, 10, 30, 13, 0);
    expect((await d.tick()).recaps).toBe(1);
  });

  test("survives a restart without sending the week twice", async () => {
    clock = Date.UTC(2026, 10, 30, 9, 5);
    expect((await dispatcher().tick()).recaps).toBe(1);
    clock += 10 * MINUTE;
    expect((await dispatcher().tick()).recaps).toBe(0);
    expect(sent).toHaveLength(1);
  });

  test("respects the notifications timezone", async () => {
    // 09:30 in Tokyo on Monday is 00:30 UTC Monday; Sunday 23:30 UTC is Monday 08:30 there.
    settings = { timezone: "Asia/Tokyo", channels: [webhook()] };
    const d = dispatcher();
    clock = Date.UTC(2026, 10, 29, 23, 30);
    expect((await d.tick()).recaps).toBe(0);
    clock = Date.UTC(2026, 10, 30, 0, 30);
    expect((await d.tick()).recaps).toBe(1);
    expect(reads).toEqual(["Asia/Tokyo"]);
    // Monday 09:30 UTC is already Monday evening in Tokyo: sent, not again.
    clock = Date.UTC(2026, 10, 30, 9, 30);
    expect((await d.tick()).recaps).toBe(0);
    expect(sent).toHaveLength(1);
  });

  test("a timezone behind UTC waits for its own Monday morning", async () => {
    settings = { timezone: "America/Los_Angeles", channels: [webhook()] };
    const d = dispatcher();
    // Monday 09:30 UTC is Monday 01:30 in Los Angeles: too early.
    clock = Date.UTC(2026, 10, 30, 9, 30);
    expect((await d.tick()).recaps).toBe(0);
    // Monday 17:05 UTC is 09:05 there.
    clock = Date.UTC(2026, 10, 30, 17, 5);
    expect((await d.tick()).recaps).toBe(1);
  });

  test("a quiet week sends nothing and is not re-read every tick", async () => {
    current = stats({});
    const d = dispatcher();
    clock = Date.UTC(2026, 10, 30, 9, 5);
    expect((await d.tick()).recaps).toBe(0);
    clock += MINUTE;
    await d.tick();
    expect(sent).toEqual([]);
    expect(reads).toHaveLength(1);
  });

  test("a failed send is retried later the same day", async () => {
    fail = true;
    const d = dispatcher();
    clock = Date.UTC(2026, 10, 30, 9, 5);
    expect((await d.tick()).recaps).toBe(0);
    fail = false;
    clock += MINUTE;
    expect((await d.tick()).recaps).toBe(0);
    clock += 15 * MINUTE;
    expect((await d.tick()).recaps).toBe(1);
    expect(sent).toHaveLength(1);
  });

  test("channels without weekly_recap get no recap", async () => {
    settings = { timezone: "UTC", channels: [webhook({ weeklyRecap: undefined })] };
    clock = Date.UTC(2026, 10, 30, 9, 5);
    expect((await dispatcher().tick()).recaps).toBe(0);
    expect(reads).toEqual([]);
  });

  test("an existing delivery table gains the recap column", () => {
    const legacy = new Database(join(dir, "legacy.db"));
    legacy.run(`CREATE TABLE notification_delivery_channels (
      channel TEXT PRIMARY KEY, since INTEGER NOT NULL, last_active_at INTEGER,
      last_digest_day TEXT, last_digest_at INTEGER)`);
    initDeliverySchema(legacy);
    initDeliverySchema(legacy);
    const columns = legacy
      .query("PRAGMA table_info(notification_delivery_channels)")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(columns).toContain("last_recap_day");
    legacy.close();
  });

  test("the default stats reader reads the workspace database", () => {
    const dbPath = join(dir, "stats.db");
    new RunStore(dbPath).close();
    new WorkerState(dbPath).close();
    const read = recapStatsReader(dbPath);
    const result = read(7 * 24 * HOUR, "UTC");
    expect(result.mergedPrs).toBe(0);
    expect(result.activity.timezone).toBe("UTC");
    expect(buildWeeklyRecap(result, WINDOW, BASE)).toBeNull();
  });
});
