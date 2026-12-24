import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveLinearOAuthCredential } from "@devintern/task-trackers";
import { createBackend } from "./lib/backends";
import { loadConfig } from "./lib/config";
import { writeFile } from "./lib/runtime/fs.js";

describe("devpm Linear credentials", () => {
  const savedEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "devpm-linear-"));
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  test("uses LINEAR_API_KEY when the worker also has a linear.json", async () => {
    await saveLinearOAuthCredential(
      {
        version: 1,
        accessToken: "worker-access",
        refreshToken: "worker-refresh",
        expiresAt: Date.now() + 86_400_000,
        organizationId: "org-1",
        organizationName: "Acme",
        appUserId: "app-user-1",
        scopes: ["read", "write"],
        clientId: "client-1",
      },
      { workspaceDir: dir },
    );
    await writeFile(
      join(dir, ".devintern-pm", ".env"),
      "TASK_TRACKER=linear\nLINEAR_API_KEY=lin_api_pm\n",
    );
    process.env.DEVINTERN_WORKSPACE_DIR = dir;
    delete process.env.LINEAR_API_URL;
    const sent: Array<string | null> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("Authorization"));
      return Response.json({ data: { teams: { nodes: [] } } });
    }) as typeof fetch;

    const config = await loadConfig({
      baseDir: dir,
      harnessName: "claude-code",
      cliPath: process.execPath,
    });
    const backend = await createBackend(config);
    await backend.getProjects?.();

    expect(sent).toEqual(["lin_api_pm"]);
  });
});
