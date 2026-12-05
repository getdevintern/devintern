/**
 * Dashboard access control through the built CLI: `worker access token
 * create|list|revoke`, bearer-token callers on the standalone dashboard,
 * `GET /api/access/me`, the 403 `{ error, requiredLevel }` shape, the
 * assistant's per-chat-kind levels, and the Tailscale Funnel refusal.
 */

import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DashboardFixture } from "../../helpers/dashboard";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerAddResult } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

interface TokenJson {
  id: string;
  label: string;
  level: string;
  status: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  token?: string;
}

function access(worker: WorkerFixture, args: string[]): Promise<WorkerAddResult> {
  return worker.runCli(["worker", "access", "token", ...args]);
}

function parseJson<T>(result: WorkerAddResult): T {
  expect(result.exitCode, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim()) as T;
}

cliTest(
  "access tokens: created once, listed without values, enforced by level, revocable",
  async () => {
    const worker = new WorkerFixture();
    let dashboard: DashboardFixture | undefined;
    try {
      await worker.prepare();

      const readToken = parseJson<TokenJson>(
        await access(worker, ["create", "--level", "read", "--label", "e2e reader", "--json"]),
      );
      expect(readToken).toMatchObject({ level: "read", label: "e2e reader", status: "active" });
      expect(readToken.token).toMatch(/^dvi_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/);
      const secret = readToken.token as string;

      const actText = await access(worker, [
        "create",
        "--level",
        "act",
        "--label",
        "e2e actor",
        "--expires",
        "1h",
      ]);
      expect(actText.exitCode, actText.stderr).toBe(0);
      expect(actText.stdout).toContain("Copy it now: it is not shown again.");
      const actSecret = /dvi_[a-f0-9]{12}_[A-Za-z0-9_-]{43}/.exec(actText.stdout)?.[0];
      expect(actSecret).toBeDefined();

      const bad = await access(worker, ["create", "--level", "owner", "--label", "x"]);
      expect(bad.exitCode).toBe(1);
      expect(bad.stderr).toContain("--level must be one of read, act, admin.");

      const listed = await access(worker, ["list", "--json"]);
      const tokens = parseJson<{ tokens: TokenJson[] }>(listed).tokens;
      expect(tokens.map((token) => token.label).sort()).toEqual(["e2e actor", "e2e reader"]);
      expect(tokens.every((token) => token.token === undefined)).toBe(true);
      const listedText = await access(worker, ["list"]);
      for (const output of [listed.stdout, listed.stderr, listedText.stdout, listedText.stderr]) {
        expect(output).not.toContain(secret);
        expect(output).not.toContain(actSecret as string);
      }

      dashboard = await DashboardFixture.start(worker, {
        args: ["--workspace", join(worker.workspaceDir, "workspace.toml")],
      });
      const { baseUrl } = dashboard;
      const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

      const local = await fetch(`${baseUrl}/api/access/me`);
      expect(await local.json()).toEqual({
        caller: { kind: "local" },
        level: "admin",
        pageChatLevel: "admin",
      });

      const me = await fetch(`${baseUrl}/api/access/me`, { headers: bearer(secret) });
      expect(me.status).toBe(200);
      expect(await me.json()).toEqual({
        caller: { kind: "token", tokenId: readToken.id, label: "e2e reader", level: "read" },
        level: "read",
        pageChatLevel: "admin",
      });

      // A read token can read and mark notifications read, but not queue work or mute.
      expect((await fetch(`${baseUrl}/api/overview`, { headers: bearer(secret) })).status).toBe(
        200,
      );
      const readAll = await fetch(`${baseUrl}/api/notifications/read-all`, {
        method: "POST",
        headers: { ...bearer(secret), "Content-Type": "application/json" },
      });
      expect(readAll.status).toBe(200);
      const denied = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: { ...bearer(secret), "Content-Type": "application/json" },
        body: JSON.stringify({ repo: worker.repoName, title: "not allowed" }),
      });
      expect(denied.status).toBe(403);
      const deniedBody = (await denied.json()) as { error: string; requiredLevel: string };
      expect(deniedBody.requiredLevel).toBe("act");
      expect(deniedBody.error).toContain("needs act access");
      // Muting stops Slack/email delivery for everyone, so it needs act too.
      const mute = await fetch(`${baseUrl}/api/notifications/mute`, {
        method: "POST",
        headers: { ...bearer(secret), "Content-Type": "application/json" },
        body: JSON.stringify({ groupKey: "x" }),
      });
      expect(mute.status).toBe(403);
      expect(((await mute.json()) as { requiredLevel: string }).requiredLevel).toBe("act");

      const wrong = await fetch(`${baseUrl}/api/access/me`, {
        headers: bearer(`${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`),
      });
      expect(wrong.status).toBe(401);
      expect(await wrong.json()).toEqual({ error: "unauthorized: invalid access token" });
      // Never from a query string.
      const query = await fetch(`${baseUrl}/api/access/me?access_token=${secret}`);
      expect(((await query.json()) as { caller: { kind: string } }).caller.kind).toBe("local");

      // Tailscale Funnel requests are refused, API and UI alike.
      for (const path of ["/api/health", "/"]) {
        const funnel = await fetch(`${baseUrl}${path}`, {
          headers: { "Tailscale-Funnel-Request": "?1" },
        });
        expect(funnel.status).toBe(403);
      }

      const used = parseJson<{ tokens: TokenJson[] }>(await access(worker, ["list", "--json"]));
      expect(used.tokens.find((token) => token.id === readToken.id)?.lastUsedAt).not.toBeNull();

      const revoked = parseJson<TokenJson & { revoked: boolean; alreadyRevoked: boolean }>(
        await access(worker, ["revoke", readToken.id, "--json"]),
      );
      expect(revoked).toMatchObject({ id: readToken.id, revoked: true, alreadyRevoked: false });
      expect(revoked.token).toBeUndefined();
      const again = parseJson<{ alreadyRevoked: boolean }>(
        await access(worker, ["revoke", readToken.id, "--json"]),
      );
      expect(again.alreadyRevoked).toBe(true);
      const missing = await access(worker, ["revoke", "000000000000"]);
      expect(missing.exitCode).toBe(1);

      const afterRevoke = await fetch(`${baseUrl}/api/access/me`, { headers: bearer(secret) });
      expect(afterRevoke.status).toBe(401);
      expect(await afterRevoke.json()).toEqual({ error: "unauthorized: access token revoked" });

      expect(dashboard.stdout + dashboard.stderr).not.toContain(secret);
    } finally {
      await dashboard?.stop();
      await worker.dispose();
    }
  },
  120_000,
);

cliTest(
  "plain `devintern dashboard` follows the default workspace's [dashboard.access], read-only when it cannot load",
  async () => {
    const worker = new WorkerFixture();
    const proxyOrigin = "https://proxy.e2e.example";
    let dashboard: DashboardFixture | undefined;
    try {
      await worker.prepare();
      const configPath = join(worker.workspaceDir, "workspace.toml");
      const original = readFileSync(configPath, "utf8");
      const start = () =>
        DashboardFixture.start(worker, {
          args: ["--allow-origin", proxyOrigin, "--no-tailscale-autodetect"],
          env: { DASHBOARD_TAILSCALE_AUTODETECT: "0" },
        });
      const levelVia = async (baseUrl: string, origin: string) =>
        (
          (await (
            await fetch(`${baseUrl}/api/access/me`, { headers: { Origin: origin } })
          ).json()) as {
            level: string | null;
          }
        ).level;

      // No --workspace: the default workspace's `act = []` still applies.
      writeFileSync(configPath, `${original}\n[dashboard.access]\nact = []\n`);
      dashboard = await start();
      expect(await levelVia(dashboard.baseUrl, proxyOrigin)).toBe("read");
      expect(await levelVia(dashboard.baseUrl, dashboard.baseUrl)).toBe("admin");
      const denied = await fetch(`${dashboard.baseUrl}/api/tasks`, {
        method: "POST",
        headers: { Origin: proxyOrigin, "Content-Type": "application/json" },
        body: JSON.stringify({ repo: worker.repoName, title: "not allowed" }),
      });
      expect(denied.status).toBe(403);
      await dashboard.stop();
      dashboard = undefined;

      // A workspace.toml that fails to load leaves other devices read-only
      // (the defaults would have given them act).
      writeFileSync(configPath, `${original}\n[dashboard.access]\nowner = []\n`);
      dashboard = await start();
      expect(await levelVia(dashboard.baseUrl, proxyOrigin)).toBe("read");
      expect(dashboard.stdout + dashboard.stderr).toContain(
        "Other devices are read-only until workspace.toml loads again.",
      );
    } finally {
      await dashboard?.stop();
      await worker.dispose();
    }
  },
  120_000,
);

/**
 * Seed one workspace chat and one page chat about PR `repo#7`. A real turn
 * needs an agent harness, so the rows are written the way the assistant
 * store writes them.
 */
function seedAssistantChats(dbPath: string, repo: string): void {
  mkdirSync(join(dbPath, ".."), { recursive: true });
  const db = new Database(dbPath, { create: true });
  try {
    db.run(`CREATE TABLE IF NOT EXISTS assistant_chats (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, harness TEXT, session_id TEXT,
      cwd TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      active_turn_id TEXT, kind TEXT NOT NULL DEFAULT 'workspace', subject TEXT,
      subject_key TEXT)`);
    db.run(`CREATE TABLE IF NOT EXISTS assistant_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, id TEXT NOT NULL,
      role TEXT NOT NULL, parts TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE (chat_id, id))`);
    const insert = db.prepare(
      `INSERT INTO assistant_chats (id, title, cwd, created_at, updated_at, kind, subject, subject_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run("w1", "Add a repo", "/tmp/w1", 1, 1, "workspace", null, null);
    insert.run(
      "p1",
      "Review this PR",
      "/tmp/p1",
      2,
      2,
      "page",
      JSON.stringify({ type: "pr", repo, number: 7 }),
      `pr:${repo.toLowerCase()}#7`,
    );
  } finally {
    db.close();
  }
}

cliTest(
  "assistant chats: an act token sees page chats only, a read token none",
  async () => {
    const worker = new WorkerFixture();
    let dashboard: DashboardFixture | undefined;
    try {
      await worker.prepare();
      seedAssistantChats(worker.dbPath, worker.repoName);
      const token = async (level: string) =>
        parseJson<TokenJson>(
          await access(worker, ["create", "--level", level, "--label", `e2e ${level}`, "--json"]),
        ).token as string;
      const actToken = await token("act");
      const readToken = await token("read");
      // Page chats are admin-only by default; opt `act` callers in.
      const configPath = join(worker.workspaceDir, "workspace.toml");
      writeFileSync(
        configPath,
        `${readFileSync(configPath, "utf8")}\n[dashboard.access]\npage_chat_level = "act"\n`,
      );
      dashboard = await DashboardFixture.start(worker, {
        args: ["--workspace", join(worker.workspaceDir, "workspace.toml")],
      });
      const { baseUrl } = dashboard;
      const get = (path: string, secret?: string) =>
        fetch(
          `${baseUrl}${path}`,
          secret ? { headers: { Authorization: `Bearer ${secret}` } } : {},
        );
      type ChatList = { chats: Array<{ id: string; kind: string; subject: unknown }> };

      // Local admin: both kinds, with kind and subject on each chat.
      const all = (await (await get("/api/assistant/chats")).json()) as ChatList;
      expect(all.chats.map((chat) => [chat.id, chat.kind])).toEqual([
        ["p1", "page"],
        ["w1", "workspace"],
      ]);
      expect(all.chats[0]?.subject).toMatchObject({ type: "pr", repo: worker.repoName, number: 7 });
      expect(all.chats[1]?.subject).toBeNull();

      // act: page chats only; a workspace chat is admin-only.
      const listed = await get("/api/assistant/chats", actToken);
      expect(listed.status).toBe(200);
      expect(((await listed.json()) as ChatList).chats.map((chat) => chat.id)).toEqual(["p1"]);
      expect((await get("/api/assistant/chats/p1", actToken)).status).toBe(200);
      const workspaceChat = await get("/api/assistant/chats/w1", actToken);
      expect(workspaceChat.status).toBe(403);
      expect(((await workspaceChat.json()) as { requiredLevel: string }).requiredLevel).toBe(
        "admin",
      );
      const subject = encodeURIComponent(
        JSON.stringify({ kind: "pr", repo: worker.repoName, number: 7 }),
      );
      const bySubject = await get(`/api/assistant/chats?subject=${subject}`, actToken);
      expect(((await bySubject.json()) as ChatList).chats.map((chat) => chat.id)).toEqual(["p1"]);
      const byType = await get("/api/assistant/chats?subjectType=pr", actToken);
      expect(((await byType.json()) as ChatList).chats.map((chat) => chat.id)).toEqual(["p1"]);

      // read: no assistant routes at all.
      for (const path of ["/api/assistant/chats", "/api/assistant/chats/p1"]) {
        const denied = await get(path, readToken);
        expect([path, denied.status]).toEqual([path, 403]);
      }
    } finally {
      await dashboard?.stop();
      await worker.dispose();
    }
  },
  120_000,
);
