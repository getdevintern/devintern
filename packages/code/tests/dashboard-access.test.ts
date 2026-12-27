import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { startDashboardServer } from "../src/dashboard-server";
import {
  dashboardAccessLevel,
  dashboardCallerActor,
  defaultDashboardAccessSettings,
  requiredDashboardLevel,
  requireLevel,
} from "../src/lib/observability/dashboard-access";
import type {
  DashboardAccessLevel,
  DashboardAccessSettings,
  DashboardCaller,
  DashboardRouteLevel,
} from "../src/lib/observability/dashboard-access";
import {
  loadWorkspaceAccessSettings,
  workspaceAccessSettingsSource,
} from "../src/lib/observability/dashboard-access-settings";
import { InjectedTaskStore } from "../src/lib/state/injected-tasks";
import { RunStore } from "../src/lib/state/run-recorder";
import type { AccessTokenVerification } from "../src/lib/state/access-tokens";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { validateReloadedWorkspaceConfig } from "../src/lib/workspace/worker-reload";

const TS_HOST = "box.tail125e4f.ts.net";

/** Every existing write route and the level it needs. */
const WRITE_ROUTES: Array<{ path: string; level: DashboardAccessLevel }> = [
  { path: "/api/notifications/1/read", level: "read" },
  { path: "/api/notifications/read-all", level: "read" },
  { path: "/api/notifications/mute", level: "act" },
  { path: "/api/notifications/unmute", level: "act" },
  { path: "/api/notifications/1/resolve", level: "act" },
  { path: "/api/plans/plan_0123456789/enqueue", level: "act" },
  { path: "/api/plans/plan_0123456789/cancel", level: "act" },
  { path: "/api/plans/plan_0123456789/pause", level: "act" },
  { path: "/api/plans/plan_0123456789/resume", level: "act" },
  { path: "/api/plans/plan_0123456789/questions/12/answer", level: "act" },
  { path: "/api/tasks", level: "act" },
  { path: "/api/tasks/local-x/cancel", level: "act" },
  { path: "/api/tasks/local-x/resume", level: "act" },
  { path: "/api/harnesses/claude/clear-limit", level: "act" },
  { path: "/api/runs/1/retry", level: "act" },
  { path: "/api/runs/1/suggestions/1-0/dismiss", level: "act" },
  { path: "/api/runs/1/suggestions/1-0/reopen", level: "act" },
  { path: "/api/advisor/findings/verify-loops%3Aall/dismiss", level: "act" },
  { path: "/api/advisor/findings/verify-loops%3Aall/fixed", level: "act" },
  { path: "/api/advisor/findings/verify-loops%3Aall/reopen", level: "act" },
  { path: "/api/advisor/opportunities/feature%3Aauto-merge/enable", level: "admin" },
  { path: "/api/automations/nightly/run", level: "act" },
  { path: "/api/automations", level: "admin" },
  { path: "/api/automations/nightly/pause", level: "admin" },
  { path: "/api/runs/1/report/preview", level: "act" },
  { path: "/api/reports/preview", level: "act" },
  { path: "/api/reports", level: "act" },
];

const LOCAL: DashboardCaller = { kind: "local" };
const ALICE: DashboardCaller = { kind: "tailscale", login: "alice@example.com", name: "Alice" };
const ANON: DashboardCaller = { kind: "remote-anonymous", origin: "https://dash.example" };

describe("required levels", () => {
  test("every existing write route maps to its level; GETs need read", () => {
    for (const route of WRITE_ROUTES) {
      expect([route.path, requiredDashboardLevel("POST", route.path)]).toEqual([
        route.path,
        route.level,
      ]);
    }
    expect(requiredDashboardLevel("GET", "/api/runs")).toBe("read");
    expect(requiredDashboardLevel("HEAD", "/api/runs")).toBe("read");
    expect(requiredDashboardLevel("GET", "/api/access/me")).toBe("public");
    // Shows lines of workspace.toml.
    expect(
      requiredDashboardLevel("GET", "/api/advisor/opportunities/feature%3Aci-repair/change"),
    ).toBe("admin");
  });

  test("assistant chat routes need act (the chat kind's level is checked in the handler)", () => {
    for (const path of [
      "/api/assistant/status",
      "/api/assistant/chats",
      "/api/assistant/chats/c1",
      "/api/assistant/chat/c1/stream",
    ]) {
      expect([path, requiredDashboardLevel("GET", path)]).toEqual([path, "act"]);
      expect([path, requiredDashboardLevel("HEAD", path)]).toEqual([path, "act"]);
    }
    for (const path of ["/api/assistant/chat", "/api/assistant/chat/c1/stop"]) {
      expect([path, requiredDashboardLevel("POST", path)]).toEqual([path, "act"]);
    }
    // Any other assistant path, GETs included, stays admin-only.
    expect(requiredDashboardLevel("GET", "/api/assistant/other")).toBe("admin");
  });

  test("assistant proposal actions need act (config proposals check admin in the handler)", () => {
    expect(requiredDashboardLevel("POST", "/api/assistant/proposals/p_1/apply")).toBe("act");
    expect(requiredDashboardLevel("POST", "/api/assistant/proposals/p_1/discard")).toBe("act");
    expect(requiredDashboardLevel("POST", "/api/assistant/proposals/p_1/other")).toBe("admin");
  });

  test("an undeclared write route is admin-only", () => {
    expect(requiredDashboardLevel("POST", "/api/assistant/anything")).toBe("admin");
    expect(requiredDashboardLevel("PATCH", "/api/automations/nightly")).toBe("admin");
    expect(requiredDashboardLevel("DELETE", "/api/tasks/local-x")).toBe("admin");
  });

  test("editing a pending task needs act", () => {
    expect(requiredDashboardLevel("PATCH", "/api/tasks/local-x")).toBe("act");
  });

  test("PATCH and DELETE routes can declare their level, matched by method", () => {
    const routes: DashboardRouteLevel[] = [
      { method: "PATCH", pattern: /^\/api\/tasks\/[^/]+$/, level: "act" },
      { method: "DELETE", pattern: /^\/api\/tasks\/[^/]+$/, level: "read" },
    ];
    expect(requiredDashboardLevel("PATCH", "/api/tasks/local-x", routes)).toBe("act");
    expect(requiredDashboardLevel("patch", "/api/tasks/local-x", routes)).toBe("act");
    expect(requiredDashboardLevel("DELETE", "/api/tasks/local-x", routes)).toBe("read");
    // Another method on the same path falls back to its default.
    expect(requiredDashboardLevel("POST", "/api/tasks/local-x", routes)).toBe("admin");
    expect(requiredDashboardLevel("GET", "/api/tasks/local-x", routes)).toBe("read");
  });
});

describe("caller levels", () => {
  test("defaults keep read and act open, admin loopback only", () => {
    const defaults = defaultDashboardAccessSettings();
    expect(defaults).toEqual({ read: ["*"], act: ["*"], admin: [], pageChatLevel: "admin" });
    expect(dashboardAccessLevel(LOCAL, defaults)).toBe("admin");
    expect(dashboardAccessLevel(ALICE, defaults)).toBe("act");
    expect(dashboardAccessLevel(ANON, defaults)).toBe("act");
  });

  test("tailscale callers match their login (case-insensitively) or *; anonymous only *", () => {
    const settings: DashboardAccessSettings = {
      read: ["*"],
      act: ["Alice@Example.com"],
      admin: ["owner@example.com"],
      pageChatLevel: "admin",
    };
    expect(dashboardAccessLevel(ALICE, settings)).toBe("act");
    expect(dashboardAccessLevel(ANON, settings)).toBe("read");
    expect(
      dashboardAccessLevel({ kind: "tailscale", login: "owner@example.com", name: "O" }, settings),
    ).toBe("admin");
    const closed: DashboardAccessSettings = {
      read: [],
      act: [],
      admin: [],
      pageChatLevel: "admin",
    };
    expect(dashboardAccessLevel(ANON, closed)).toBeNull();
    expect(dashboardAccessLevel(LOCAL, closed)).toBe("admin");
  });

  test("tokens have the level they were created with, whatever the settings", () => {
    const token: DashboardCaller = { kind: "token", tokenId: "t", label: "ci", level: "read" };
    expect(
      dashboardAccessLevel(token, { read: [], act: [], admin: [], pageChatLevel: "admin" }),
    ).toBe("read");
  });

  test("requireLevel returns the 403 shape", () => {
    const settings: DashboardAccessSettings = {
      read: ["*"],
      act: ["alice@example.com"],
      admin: [],
      pageChatLevel: "admin",
    };
    expect(requireLevel(ALICE, "act", settings)).toBeNull();
    expect(requireLevel(LOCAL, "admin")).toBeNull();
    const denied = requireLevel(ALICE, "admin", settings);
    expect(denied?.status).toBe(403);
    expect(denied?.body.requiredLevel).toBe("admin");
    expect(denied?.body.error).toContain("[dashboard.access]");
  });

  test("audit labels", () => {
    expect(dashboardCallerActor(LOCAL)).toBe("dashboard:local");
    expect(dashboardCallerActor(ALICE)).toBe("dashboard:alice@example.com");
    expect(dashboardCallerActor({ kind: "token", tokenId: "t", label: "ci", level: "act" })).toBe(
      "dashboard:token:ci",
    );
    expect(dashboardCallerActor(ANON)).toBe("dashboard:remote");
  });
});

describe("[dashboard.access] parsing", () => {
  const base = '[defaults]\ntracker = "jira"\n';

  test("defaults when absent; set levels replace their default", () => {
    expect(parseWorkspaceConfig(base).dashboard.access).toEqual({
      read: ["*"],
      act: ["*"],
      admin: [],
      pageChatLevel: "admin",
    });
    const config = parseWorkspaceConfig(
      `${base}[dashboard.access]\nact = ["alice@example.com"]\nadmin = ["owner@example.com"]\n`,
    );
    expect(config.dashboard.access).toEqual({
      read: ["*"],
      act: ["alice@example.com"],
      admin: ["owner@example.com"],
      pageChatLevel: "admin",
    });
  });

  test("page_chat_level accepts admin or act and rejects anything else", () => {
    const level = (value: string) =>
      parseWorkspaceConfig(`${base}[dashboard.access]\npage_chat_level = ${value}\n`).dashboard
        .access.pageChatLevel;
    expect(level('"act"')).toBe("act");
    expect(level('"admin"')).toBe("admin");
    for (const bad of ['"read"', '"everyone"', "true"]) {
      expect(() => level(bad)).toThrow("[dashboard.access].page_chat_level must be one of");
    }
  });

  test("rejects unknown keys, non-lists, and malformed entries", () => {
    const cases: Array<[string, string]> = [
      ['[dashboard.access]\nowner = ["*"]\n', "[dashboard.access].owner is not supported"],
      ['[dashboard.access]\nread = "*"\n', "[dashboard.access].read must be an array"],
      ['[dashboard.access]\nact = ["a*b"]\n', 'entry "a*b" is invalid'],
      ['[dashboard.access]\nadmin = ["two words"]\n', 'entry "two words" is invalid'],
      ['[dashboard]\naccess = "everyone"\n', "[dashboard.access] must be a table."],
    ];
    for (const [toml, message] of cases) {
      expect(() => parseWorkspaceConfig(`${base}${toml}`)).toThrow(message);
    }
  });

  test("a worker reload accepts [dashboard.access] edits but not other [dashboard] keys", () => {
    const current = parseWorkspaceConfig(base);
    const context = { multiTeam: false, sourceCount: 1 };
    const next = parseWorkspaceConfig(`${base}[dashboard.access]\nadmin = ["owner@example.com"]\n`);
    expect(() => validateReloadedWorkspaceConfig(next, current, context)).not.toThrow();
    const origins = parseWorkspaceConfig(
      `${base}[dashboard]\nallowed_origins = ["https://dash.example.internal"]\n`,
    );
    expect(() => validateReloadedWorkspaceConfig(origins, current, context)).toThrow(
      "startup-only",
    );
  });

  test("the standalone dashboard re-reads [dashboard.access] when workspace.toml changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "dashboard-access-settings-"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const path = join(dir, "workspace.toml");
      writeFileSync(path, base);
      const source = workspaceAccessSettingsSource(
        path,
        parseWorkspaceConfig(base).dashboard.access,
      );
      expect(source().admin).toEqual([]);
      writeFileSync(path, `${base}[dashboard.access]\nadmin = ["owner@example.com"]\n# changed\n`);
      // A different size/mtime is a change; force a distinct mtime for coarse clocks.
      const { utimesSync } = require("fs");
      utimesSync(path, new Date(), new Date(Date.now() + 5_000));
      expect(source().admin).toEqual(["owner@example.com"]);
      writeFileSync(path, `${base}[dashboard.access]\nowner = []\n`);
      utimesSync(path, new Date(), new Date(Date.now() + 10_000));
      // An invalid edit keeps the last good grants.
      expect(source().admin).toEqual(["owner@example.com"]);
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a workspace.toml that fails to load makes other devices read-only until it loads", () => {
    const dir = mkdtempSync(join(tmpdir(), "dashboard-access-settings-"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const path = join(dir, "workspace.toml");
      writeFileSync(
        path,
        `${base}[dashboard.access]
owner = []
`,
      );
      const source = loadWorkspaceAccessSettings(path);
      expect(source()).toEqual({ read: ["*"], act: [], admin: [], pageChatLevel: "admin" });
      expect(dashboardAccessLevel(ANON, source())).toBe("read");
      expect(requireLevel(ANON, "act", source())).not.toBeNull();
      expect(dashboardAccessLevel(LOCAL, source())).toBe("admin");
      writeFileSync(
        path,
        `${base}[dashboard.access]
act = ["alice@example.com"]
`,
      );
      const { utimesSync } = require("fs");
      utimesSync(path, new Date(), new Date(Date.now() + 5_000));
      expect(source()).toEqual({
        read: ["*"],
        act: ["alice@example.com"],
        admin: [],
        pageChatLevel: "admin",
      });
      // A valid file at startup is used as is.
      expect(loadWorkspaceAccessSettings(path)().act).toEqual(["alice@example.com"]);
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("permission matrix over the server", () => {
  let dir: string;
  let previousAutodetect: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dashboard-access-server-"));
    previousAutodetect = process.env.DASHBOARD_TAILSCALE_AUTODETECT;
  });

  afterEach(() => {
    if (previousAutodetect === undefined) delete process.env.DASHBOARD_TAILSCALE_AUTODETECT;
    else process.env.DASHBOARD_TAILSCALE_AUTODETECT = previousAutodetect;
    rmSync(dir, { recursive: true, force: true });
  });

  const tokens: Record<string, DashboardAccessLevel> = {
    "read-token": "read",
    "act-token": "act",
    "admin-token": "admin",
  };
  const verifyToken = (value: string): AccessTokenVerification => {
    const level = tokens[value];
    if (!level) return { ok: false, reason: "invalid" };
    return {
      ok: true,
      token: {
        id: value,
        label: value,
        level,
        createdAt: 0,
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    };
  };

  function server(settings?: DashboardAccessSettings, extra = {}) {
    const triggers: Array<{ id: string; actor?: string }> = [];
    const log = spyOn(console, "log").mockImplementation(() => {});
    const instance = startDashboardServer({
      port: 0,
      dbPath: join(dir, "queue.db"),
      workingDir: dir,
      workspaceDir: dir,
      tailscaleAutodetect: false,
      verifyToken,
      accessSettings: settings ? () => settings : undefined,
      automationActions: {
        list: () => [
          { id: "nightly", enabled: true, interval: "1d", prompt: "Tidy up.", openPr: false },
        ],
        trigger: async (id, options) => {
          triggers.push({ id, actor: options?.actor });
          return { ok: true };
        },
      },
      ...extra,
    });
    log.mockRestore();
    return { instance, triggers };
  }

  async function post(base: string, path: string, token: string): Promise<Response> {
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ groupKey: "x" }),
    });
  }

  test("tokens below a route's level get 403 { error, requiredLevel }; others pass", async () => {
    const { instance } = server();
    try {
      const base = `http://127.0.0.1:${instance.port}`;
      for (const route of WRITE_ROUTES) {
        for (const [token, level] of Object.entries(tokens)) {
          const response = await post(base, route.path, token);
          const allowed =
            ["read", "act", "admin"].indexOf(level) >=
            ["read", "act", "admin"].indexOf(route.level);
          const label = `${token} ${route.path} -> ${response.status}`;
          if (allowed) {
            expect([label, response.status === 403]).toEqual([label, false]);
          } else {
            expect([label, response.status]).toEqual([label, 403]);
            const body = (await response.json()) as Record<string, unknown>;
            expect(Object.keys(body).sort()).toEqual(["error", "requiredLevel"]);
            expect(body.requiredLevel).toBe(route.level);
          }
        }
      }
      // Undeclared PATCH and DELETE routes are admin-only, checked before dispatch.
      for (const method of ["PATCH", "DELETE"]) {
        for (const [token, level] of Object.entries(tokens)) {
          const path = method === "PATCH" ? "/api/automations/nightly" : "/api/tasks/local-x";
          const response = await fetch(`${base}${path}`, {
            method,
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: "{}",
          });
          const label = `${token} ${method} -> ${response.status}`;
          expect([label, response.status === 403]).toEqual([label, level !== "admin"]);
          if (level !== "admin") {
            expect(((await response.json()) as Record<string, unknown>).requiredLevel).toBe(
              "admin",
            );
          }
        }
      }
      expect(
        (await fetch(`${base}/api/runs`, { headers: { Authorization: "Bearer read-token" } }))
          .status,
      ).toBe(200);
      expect(
        (await fetch(`${base}/api/runs`, { headers: { Authorization: "Bearer nope" } })).status,
      ).toBe(401);
    } finally {
      instance.stop(true);
    }
  });

  test("only act callers can send a reply with a re-queue, stored under their name", async () => {
    const dbPath = join(dir, "queue.db");
    const store = new InjectedTaskStore(dbPath);
    const runs = new RunStore(dbPath);
    store.enqueue({
      taskKey: "local-x",
      repo: "web",
      title: "X",
      body: "",
      taskFile: join(dir, "x.md"),
    });
    const settle = () => {
      const task = store.claimNext()!;
      const runId = runs.createRun({ origin: "local", taskKey: "local-x", repo: "web" });
      runs.finishRun(runId, "escalated", "blocked: lint fails");
      store.finish(task.id, "done");
      return runId;
    };
    const { instance } = server();
    const send = (path: string, token: string) =>
      fetch(`http://127.0.0.1:${instance.port}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: "ship it" }),
      });
    try {
      for (const pathOf of [
        (runId: number) => `/api/runs/${runId}/retry`,
        () => "/api/tasks/local-x/resume",
      ]) {
        const path = pathOf(settle());
        const before = store.listMessages("local-x").length;
        expect((await send(path, "read-token")).status).toBe(403);
        expect(store.listMessages("local-x")).toHaveLength(before);
        expect(store.getByTaskKey("local-x")?.status).toBe("done");

        expect((await send(path, "act-token")).status).toBe(202);
        expect(store.listMessages("local-x").at(-1)).toMatchObject({
          actor: "dashboard:token:act-token",
          message: "ship it",
          stopReason: "blocked: lint fails",
        });
      }
      expect(store.listMessages("local-x")).toHaveLength(2);
    } finally {
      instance.stop(true);
      runs.close();
      store.close();
    }
  });

  test("defaults keep current behavior for remote browsers; closed read blocks GETs", async () => {
    process.env.DASHBOARD_TAILSCALE_AUTODETECT = "1";
    const status = JSON.stringify({
      Web: { [`${TS_HOST}:443`]: { Handlers: { "/": { Proxy: "PORT" } } } },
    });
    let port = 0;
    const log = spyOn(console, "log").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { instance, triggers } = server(undefined, {
      tailscaleAutodetect: true,
      tailscaleProbe: async () => {
        await Bun.sleep(0);
        return status.replace("PORT", `http://127.0.0.1:${port}`);
      },
    });
    port = instance.port ?? 0;
    try {
      const base = `http://127.0.0.1:${port}`;
      const tailnet = {
        Host: TS_HOST,
        Origin: `https://${TS_HOST}`,
        "Content-Type": "application/json",
        "X-Forwarded-For": "100.101.102.103",
        "Tailscale-User-Login": "alice@example.com",
        "Tailscale-User-Name": "Alice",
      };
      // First request triggers detection.
      await fetch(`${base}/api/health`, { headers: { Host: TS_HOST } });
      const me = await fetch(`${base}/api/access/me`, { headers: tailnet });
      expect(await me.json()).toEqual({
        caller: { kind: "tailscale", login: "alice@example.com", name: "Alice" },
        level: "act",
        pageChatLevel: "admin",
      });
      // Page chats need admin by default, even for an act caller.
      const chat = await fetch(`${base}/api/assistant/chat`, {
        method: "POST",
        headers: { ...tailnet, "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "c1",
          messages: [
            {
              id: "m1",
              role: "user",
              parts: [{ type: "text", text: "hi" }],
              metadata: { context: { kind: "run", runId: 1 }, contextPrefix: "[Context]" },
            },
          ],
        }),
      });
      expect(chat.status).toBe(403);
      expect(await chat.json()).toMatchObject({ requiredLevel: "admin" });
      const run = await fetch(`${base}/api/automations/nightly/run`, {
        method: "POST",
        headers: tailnet,
      });
      expect(run.status).toBe(202);
      expect(triggers).toEqual([{ id: "nightly", actor: "dashboard:alice@example.com" }]);
      // Admin stays loopback-only by default.
      const admin = await fetch(`${base}/api/assistant/anything`, {
        method: "POST",
        headers: tailnet,
      });
      expect(admin.status).toBe(403);
      const local = await fetch(`${base}/api/assistant/chat/c1/stop`, {
        method: "POST",
        headers: { Origin: base, "Content-Type": "application/json" },
      });
      expect(local.status).toBe(200);
    } finally {
      instance.stop(true);
      log.mockRestore();
      warn.mockRestore();
    }
  });

  test("[dashboard.access] read = [] locks anonymous remote callers out of GETs too", async () => {
    const { instance } = server(
      { read: [], act: [], admin: [], pageChatLevel: "admin" },
      {
        allowedOrigins: [
          {
            origin: "https://dash.example",
            host: "dash.example",
            scheme: "https:",
            source: "explicit",
          },
        ],
      },
    );
    try {
      const base = `http://127.0.0.1:${instance.port}`;
      const remote = await fetch(`${base}/api/runs`, { headers: { Host: "dash.example" } });
      expect(remote.status).toBe(403);
      expect(await remote.json()).toMatchObject({ requiredLevel: "read" });
      const me = await fetch(`${base}/api/access/me`, { headers: { Host: "dash.example" } });
      expect(await me.json()).toEqual({
        caller: { kind: "remote-anonymous", origin: "https://dash.example" },
        level: null,
        pageChatLevel: "admin",
      });
      // On this machine, a loopback Origin marks a local caller (always admin).
      expect((await fetch(`${base}/api/runs`, { headers: { Origin: base } })).status).toBe(200);
      // A bare request could be a Host-rewriting proxy, so it gets the remote level.
      expect((await fetch(`${base}/api/runs`)).status).toBe(403);
    } finally {
      instance.stop(true);
    }
  });
});
