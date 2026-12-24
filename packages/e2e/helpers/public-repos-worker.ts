/**
 * A signed-in `devintern worker` whose account only has Free for public
 * repositories, against a loopback GitHub (`github-offline-worker.ts`).
 *
 * The session and the license server are the fakes of the signed-in worker
 * suites. Every other HTTP(S) request goes to a refusing recording proxy, which
 * must see none.
 */

import { expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startFakeLicenseServer } from "../providers/fake-license";
import type { FakeLicenseServer } from "../providers/fake-license";
import { FakeSupabaseAuth } from "../providers/fake-supabase-auth";
import { GitHubOfflineWorker } from "./github-offline-worker";
import type { GitHubOfflineWorkerOptions } from "./github-offline-worker";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { newSession, storeSession } from "./signed-in-worker";
import type { Session } from "./signed-in-worker";
import { releaseAll } from "./tracker-forge-pr";

const PRELOADS = [
  "github-api-redirect-preload.cjs",
  "supabase-redirect-preload.cjs",
  "license-api-redirect-preload.cjs",
]
  .map((name) => `--preload ${resolve(import.meta.dir, name)}`)
  .join(" ");

/** Run `body` with a signed-in worker that has no paid license, then release everything. */
export async function withFreeWorker(
  body: (
    offline: GitHubOfflineWorker,
    license: FakeLicenseServer,
    session: Session,
  ) => Promise<void>,
  options: GitHubOfflineWorkerOptions = {},
): Promise<void> {
  const secrets: string[] = [];
  let offline: GitHubOfflineWorker | undefined;
  let proxy: RecordingProxy | undefined;
  let license: FakeLicenseServer | undefined;
  let auth: FakeSupabaseAuth | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    license = await startFakeLicenseServer("e2e-unused-license-key");
    offline = new GitHubOfflineWorker(options);
    await offline.setup();
    const { worker } = offline;
    editToml(offline, (toml) =>
      toml.replace("[defaults]\n", "[defaults]\npr_attribution = false\n"),
    );
    const session = newSession(secrets);
    auth = new FakeSupabaseAuth(session.accessToken);
    license.answerCheck(session.accessToken, {
      kind: "verdict",
      body: { entitled: true, source: "public-repos" },
    });
    delete worker.env.DEVINTERN_SKIP_LICENSE_CHECK;
    Object.assign(worker.env, proxyEnvironment(proxy.url), {
      BUN_OPTIONS: PRELOADS,
      E2E_SUPABASE_URL: auth.url,
      E2E_DEVINTERN_URL: license.websiteUrl,
    });
    storeSession(join(worker.workspaceDir, "state", "code", ".auth-session.json"), session);
    await body(offline, license, session);
    expect(proxy.requests()).toEqual([]);
    expect(license.requests().filter((request) => !request.wellFormed)).toEqual([]);
  } catch (error) {
    failure = error;
  }
  failure = await releaseAll(
    [
      ["worker", async () => await offline?.dispose()],
      ["fake license server", async () => await license?.close()],
      ["fake Supabase auth", () => auth?.stop()],
      ["recording proxy", async () => await proxy?.close()],
    ],
    failure,
    secrets,
  );
  if (failure) throw failure;
}

/** Rewrite the live `workspace.toml`; a running worker reloads it. */
export function editToml(offline: GitHubOfflineWorker, edit: (toml: string) => string): void {
  const tomlPath = join(offline.worker.workspaceDir, "workspace.toml");
  writeFileSync(tomlPath, edit(readFileSync(tomlPath, "utf8")));
}

/** Add a second repository whose remote no host can vouch for. */
export function addLocalRepo(offline: GitHubOfflineWorker): void {
  const { remote } = offline.worker;
  editToml(offline, (toml) => `${toml}\n[[repos]]\nname = "local-only"\nremote = "${remote}"\n`);
}

/** Queue a task with the gate off, so `worker add` does not judge the repository. */
export async function enqueue(offline: GitHubOfflineWorker, title: string, repo?: string) {
  const { worker } = offline;
  worker.env.DEVINTERN_SKIP_LICENSE_CHECK = "1";
  try {
    return await worker.addTask({
      title,
      body: "Change the greeting to Hello, world! and run bun test.",
      ...(repo ? { repo } : {}),
    });
  } finally {
    delete worker.env.DEVINTERN_SKIP_LICENSE_CHECK;
  }
}
