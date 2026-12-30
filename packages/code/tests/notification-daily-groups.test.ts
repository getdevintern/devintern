import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { NotificationDispatcher } from "../src/lib/notifications/delivery/dispatcher";
import { parseNotificationsSection } from "../src/lib/notifications/delivery/config";
import { notifyPrOpened } from "../src/lib/notifications/event-rules";
import { sweepNotifications } from "../src/lib/notifications/maintenance";
import { notifyRunFinished } from "../src/lib/notifications/run-rules";
import { NotificationStore } from "../src/lib/notifications/store";
import type { Notification, NotificationInput } from "../src/lib/notifications/types";
import { RunStore } from "../src/lib/state/run-recorder";

const DEC_30 = new Date(2026, 11, 30, 12).getTime();
const DEC_31 = new Date(2026, 11, 31, 12).getTime();
const JAN_1 = new Date(2027, 0, 1, 12).getTime();

let dir: string;
let dbPath: string;
let db: Database;
let runs: RunStore;
let clock: number;
let store: NotificationStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "notification-daily-"));
  dbPath = join(dir, "queue.db");
  runs = new RunStore(dbPath);
  db = new Database(dbPath);
  clock = DEC_30;
  store = new NotificationStore(db, () => clock);
});

afterEach(() => {
  db.close();
  runs.close();
  rmSync(dir, { recursive: true, force: true });
});

function openPr(repo: string, number: number): void {
  notifyPrOpened(
    db,
    { repo, number, url: `https://github.com/${repo}/pull/${number}` },
    () => clock,
  );
}

function autoMerge(repo: string, prNumber: number): void {
  const id = runs.createRun({
    origin: "auto_merge",
    repo,
    prNumber,
    prUrl: `https://github.com/${repo}/pull/${prNumber}`,
  });
  // Settle without the store's own rules, so the rule runs under this clock.
  db.run("UPDATE runs SET status = 'succeeded' WHERE id = ?", [id]);
  notifyRunFinished(db, id, () => clock);
}

function rows(): Notification[] {
  return store.list({ includeMuted: true, limit: 200 }).notifications;
}

function visible(): string[] {
  return store
    .list({ limit: 200 })
    .notifications.map((row) => row.groupKey)
    .sort();
}

function input(groupKey: string, overrides: Partial<NotificationInput> = {}): NotificationInput {
  return { kind: "pr_opened", severity: "normal", groupKey, title: groupKey, ...overrides };
}

describe("daily PR titles", () => {
  test("one PR keeps its own title; several name the day", () => {
    openPr("acme/web", 12);
    expect(rows()[0]!.title).toBe("Opened acme/web#12");
    openPr("acme/web", 13);
    expect(rows()[0]!.title).toBe("Opened 2 PRs in acme/web on Dec 30");

    clock = JAN_1;
    autoMerge("acme/api", 1);
    expect(rows()[0]!.title).toBe("Auto-merged acme/api#1");
    autoMerge("acme/api", 2);
    expect(rows()[0]!.title).toBe("Auto-merged 2 PRs in acme/api on Jan 1");
  });

  test("the sweep corrects stored today titles without making them news", () => {
    for (const [key, title] of [
      ["pr_opened:acme/web:2026-12-30", "Opened 24 PRs in acme/web today"],
      ["pr_auto_merged:acme/web:2026-12-05", "Auto-merged 20 PRs in acme/web today"],
    ] as const) {
      const kind = key.startsWith("pr_opened") ? "pr_opened" : "pr_auto_merged";
      const { notification } = store.emit(input(key, { kind, title }));
      store.markRead(notification!.id);
    }
    store.resolve(rows()[0]!.id);
    store.emit(input("other", { kind: "escalated", title: "Nothing ran today" }));
    const before = rows();

    // Retention counts from the real clock, so keep these fixed dates.
    sweepNotifications(dbPath, Number.MAX_SAFE_INTEGER);

    const titles = new Map(rows().map((row) => [row.groupKey, row.title]));
    expect(titles.get("pr_opened:acme/web:2026-12-30")).toBe("Opened 24 PRs in acme/web on Dec 30");
    expect(titles.get("pr_auto_merged:acme/web:2026-12-05")).toBe(
      "Auto-merged 20 PRs in acme/web on Dec 5",
    );
    expect(titles.get("other")).toBe("Nothing ran today");
    expect(rows().map(({ title: _title, ...rest }) => rest)).toEqual(
      before.map(({ title: _title, ...rest }) => rest),
    );
  });
});

describe("muting a daily PR row", () => {
  test("covers the repository's series on every day, and unmute restores it", () => {
    openPr("acme/web", 1);
    clock = DEC_31;
    openPr("acme/web", 2);
    openPr("acme/web-admin", 3);
    openPr("acme/we_", 4);
    autoMerge("acme/web", 5);

    expect(store.mute("pr_opened:acme/web:2026-12-31")).toBe("pr_opened:acme/web");
    const others = [
      "pr_auto_merged:acme/web:2026-12-31",
      "pr_opened:acme/we_:2026-12-31",
      "pr_opened:acme/web-admin:2026-12-31",
    ];
    expect(visible()).toEqual(others);
    expect(store.unreadCount().unread).toBe(3);

    clock = JAN_1;
    openPr("acme/web", 6);
    expect(store.emit(input("pr_opened:acme/web:2027-01-01")).action).toBe("muted");
    expect(rows()).toHaveLength(5);
    openPr("acme/web-admin", 7);
    autoMerge("acme/web", 8);
    expect(visible()).toHaveLength(5);

    expect(store.unmute("pr_opened:acme/web")).toBe(true);
    expect(store.listMutes()).toEqual([]);
    expect(rows().every((row) => !row.muted)).toBe(true);
    expect(store.emit(input("pr_opened:acme/web:2027-01-01")).action).toBe("created");
  });

  test("an auto-merged mute leaves opened PRs alone", () => {
    openPr("acme/web", 1);
    autoMerge("acme/web", 2);
    store.mute("pr_auto_merged:acme/web:2026-12-30");
    expect(visible()).toEqual(["pr_opened:acme/web:2026-12-30"]);
  });

  test("a dated mute stored earlier covers only its day and can be removed", () => {
    openPr("acme/web", 1);
    const dated = "pr_opened:acme/web:2026-12-30";
    db.run("INSERT INTO notification_mutes (group_key, muted_at) VALUES (?, 1)", [dated]);
    db.run("UPDATE notifications SET muted = 1");
    expect(store.emit(input(dated)).action).toBe("muted");
    clock = DEC_31;
    openPr("acme/web", 2);
    expect(visible()).toEqual(["pr_opened:acme/web:2026-12-31"]);

    // A series mute on top: lifting it keeps the older dated mute in force.
    store.mute("pr_opened:acme/web:2026-12-31");
    expect(store.unmute("pr_opened:acme/web")).toBe(true);
    expect(visible()).toEqual(["pr_opened:acme/web:2026-12-31"]);

    expect(store.unmute(dated)).toBe(true);
    expect(visible()).toHaveLength(2);
    expect(store.listMutes()).toEqual([]);
  });

  test("unmuting with the dated key that muted a series lifts it", () => {
    store.mute("pr_opened:acme/web:2026-12-30");
    expect(store.unmute("pr_opened:acme/web:2026-12-30")).toBe(true);
    expect(store.listMutes()).toEqual([]);
  });

  test("other kinds keep exact-key muting", () => {
    for (const key of ["work_spawned:run:4", "escalated:x:2026-12-30"]) {
      expect(store.mute(key)).toBe(key);
    }
    expect(store.isMuted("work_spawned:run:41")).toBe(false);
    expect(store.isMuted("escalated:x:2026-12-31")).toBe(false);
  });

  test("a muted series sends nothing to a channel on the next day", async () => {
    const sent: string[] = [];
    const settings = parseNotificationsSection(
      { webhook: { url: "https://hooks.example.com/x", min_severity: "normal" } },
      [],
    );
    const dispatcher = new NotificationDispatcher(db, {
      config: () => ({
        workspace: { dashboardPort: 4400 } as never,
        dashboard: {
          allowedOrigins: [],
          tailscaleAutodetect: false,
          access: { read: ["*"], act: ["*"], admin: [], pageChatLevel: "admin" },
        },
        notifications: settings,
      }),
      deps: {
        env: {},
        fetch: async (_url, init) => {
          sent.push(String(init.body));
          return new Response("ok");
        },
        platform: "linux",
        which: () => null,
        run: async () => ({ exitCode: 0, stderr: "" }),
        sleep: async () => {},
        retryDelaysMs: [],
      },
      now: () => clock,
      log: { info: () => {}, warn: () => {} },
    });
    // Opens the channel, so later rows are news to it.
    await dispatcher.tick();
    openPr("acme/web", 1);
    await dispatcher.tick();
    expect(sent).toHaveLength(1);

    store.mute("pr_opened:acme/web:2026-12-30");
    clock = DEC_31;
    openPr("acme/web", 2);
    openPr("acme/web-admin", 3);
    await dispatcher.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("acme/web-admin");
  });
});
