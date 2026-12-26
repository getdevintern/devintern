/**
 * An offline `devintern worker` whose only GitHub credential is a stored App
 * user connection (`credentials/github.json`): no `GITHUB_TOKEN`, `GH_TOKEN` or
 * `GITHUB_APP_*`.
 *
 * Builds on {@link GitHubOfflineWorker} (local bare remote behind
 * `https://github.com/e2e-org/fixture.git`, loopback `api.github.com`) and adds
 * a signed-in session, a {@link FakeRelay} for `github-oauth-refresh`, and a
 * refusing recording proxy for anything else.
 *
 * The URL rewrite keeps git local, so git never asks for a credential on its
 * own. A second `git` wrapper therefore runs `git credential fill` for
 * `https://github.com` with the exact environment of each network command and
 * logs the subcommand with a SHA-256 of the password git would have sent. The
 * token itself is never written anywhere.
 */

import { expect } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { FakeGitHubUserToken } from "../providers/fake-github-user-token";
import type { FakeGitHubUser } from "../providers/fake-github-user-token";
import { FakeSupabaseAuth } from "../providers/fake-supabase-auth";
import { DashboardFixture } from "./dashboard";
import { FakeRelay } from "./fake-relay";
import { githubCredentialPath, writeGitHubOAuthCredential } from "./github-oauth-credential";
import type { GitHubOAuthCredentialFixture } from "./github-oauth-credential";
import { GitHubOfflineWorker } from "./github-offline-worker";
import { checkedCommand } from "./process";
import { proxyEnvironment, startRecordingProxy } from "./recording-proxy";
import type { RecordingProxy } from "./recording-proxy";
import { newSession, storeSession } from "./signed-in-worker";
import { redactSecrets, releaseAll } from "./tracker-forge-pr";
import type { WorkerFixture, WorkerInjectedTask, WorkerRunRecord } from "./worker";

const PRELOADS = ["github-api-redirect-preload.cjs", "supabase-redirect-preload.cjs"]
  .map((name) => `--preload ${resolve(import.meta.dir, name)}`)
  .join(" ");
const FAST_AUTH_BACKOFF_PRELOAD = resolve(import.meta.dir, "fast-auth-backoff-preload.cjs");

/** The App's client id in every seeded credential. */
const CLIENT_ID = "Iv1.e2edevintern";

/** A unique fake user access token (`ghu_`) or refresh token (`ghr_`). */
export function fakeGitHubToken(prefix: "ghu" | "ghr"): string {
  return `${prefix}_e2e${crypto.randomUUID().replace(/-/g, "")}`;
}

/** One network `git` command and the credential git had for `https://github.com`. */
export interface GitCredentialProbe {
  subcommand: string;
  /** SHA-256 of the password, or `none` when git had no credential. */
  password: string;
}

export function tokenDigest(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Put a credential-probing `git` in front of `PATH`; returns its log file. */
function installGitCredentialProbe(worker: WorkerFixture): string {
  const dir = join(worker.root, "git-credential-probe");
  mkdirSync(dir);
  const log = join(dir, "credentials.log");
  writeFileSync(log, "");
  // The next `git` on PATH is the URL-rewriting wrapper.
  const next = Bun.which("git", { PATH: worker.env.PATH });
  if (!next) throw new Error("git is not on the fixture PATH");
  const wrapper = join(dir, "git");
  writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      "sub=",
      "skip=0",
      'for arg in "$@"; do',
      '  if [ "$skip" = 1 ]; then skip=0; continue; fi',
      '  case "$arg" in',
      "    -C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env) skip=1 ;;",
      "    -*) ;;",
      '    *) sub="$arg"; break ;;',
      "  esac",
      "done",
      'case "$sub" in',
      "  clone|fetch|pull|push|ls-remote)",
      `    pw=$(printf 'protocol=https\\nhost=github.com\\n\\n' | ${shQuote(next)} credential fill 2>/dev/null | sed -n 's/^password=//p')`,
      '    if [ -n "$pw" ]; then',
      "      digest=$(printf '%s' \"$pw\" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1)",
      "    else",
      "      digest=none",
      "    fi",
      `    printf '%s %s\\n' "$sub" "$digest" >> ${shQuote(log)}`,
      "    ;;",
      "esac",
      `exec ${shQuote(next)} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  chmodSync(wrapper, 0o700);
  worker.env.PATH = `${dir}${delimiter}${worker.env.PATH}`;
  return log;
}

/** One finished injected task and its single run. */
export interface GitHubOAuthRun {
  task: WorkerInjectedTask;
  run: WorkerRunRecord;
  branch: string;
}

export interface GitHubOAuthWorker {
  worker: WorkerFixture;
  github: FakeGitHubUserToken;
  relay: FakeRelay;
  auth: FakeSupabaseAuth;
  /** Bodies of the `github-oauth-refresh` actions the relay accepted a bearer for. */
  refreshRequests: Array<Record<string, unknown>>;
  user: FakeGitHubUser;
  /** Store a connection for {@link user}; every token in it joins the leak check. */
  seedCredential(
    tokens: Pick<GitHubOAuthCredentialFixture, "accessToken" | "refreshToken" | "expiresAt">,
  ): void;
  /** Queue one task, start the worker, and wait for the task to settle. */
  runTask(): Promise<GitHubOAuthRun>;
  /** Network `git` commands the worker ran, with the credential each one had. */
  gitProbes(): GitCredentialProbe[];
  /** `git log -1` of a branch on the bare remote, in `format`. */
  headCommit(branch: string, format: string): Promise<string>;
  /** `/api/runs` and the run's detail from the real dashboard. */
  dashboardBodies(runId: number): Promise<string[]>;
  /**
   * Fail when any token, raw or URL-encoded, is in `texts`, the worker log, or
   * any fixture file (run records, state database, task output) other than the
   * credential and session files.
   */
  expectNoSecrets(...texts: string[]): void;
  /** Failure diagnostics with every token redacted. */
  detail(): string;
}

export interface GitHubOAuthWorkerOptions {
  /** The only access token the fake GitHub accepts. */
  acceptedToken: string;
  user: FakeGitHubUser;
  /** Answer to a `github-oauth-refresh` action; unset rejects the action. */
  refreshAnswer?: () => { status?: number; body: unknown };
  /** Tokens the relay may hand out, for the leak check. */
  extraSecrets?: string[];
  /** Store a DevIntern session that has expired, so using it needs the sign-in server. */
  expiredSession?: boolean;
}

async function dashboardBodies(worker: WorkerFixture, runId: number): Promise<string[]> {
  const dashboard = await DashboardFixture.start(worker);
  try {
    const bodies: string[] = [];
    for (const path of ["/api/runs", `/api/runs/${runId}`]) {
      const response = await fetch(`${dashboard.baseUrl}${path}`);
      expect(response.status, path).toBe(200);
      bodies.push(await response.text());
    }
    return bodies;
  } finally {
    await dashboard.stop();
  }
}

/** Set up the fakes and the worker, run `body`, and release everything. */
export async function withGitHubOAuthWorker(
  options: GitHubOAuthWorkerOptions,
  body: (rig: GitHubOAuthWorker) => Promise<void>,
): Promise<void> {
  const secrets = [options.acceptedToken, ...(options.extraSecrets ?? [])];
  const sessionSeconds = options.expiredSession ? -60 : 3_600;
  const session = newSession(secrets, sessionSeconds);
  const relayToken = `drt_e2e${crypto.randomUUID().replace(/-/g, "")}`;
  secrets.push(relayToken);
  const refreshRequests: Array<Record<string, unknown>> = [];

  let github: FakeGitHubUserToken | undefined;
  const offline = new GitHubOfflineWorker({
    createFake: (bare, baseBranch) => {
      github = new FakeGitHubUserToken(bare, baseBranch, options.acceptedToken, options.user);
      return github;
    },
  });
  const { worker } = offline;
  let relay: FakeRelay | undefined;
  let auth: FakeSupabaseAuth | undefined;
  let proxy: RecordingProxy | undefined;
  let failure: unknown;
  try {
    relay = new FakeRelay({
      token: relayToken,
      accessToken: session.accessToken,
      connectActions: (action, request) => {
        if (action !== "github-oauth-refresh" || !options.refreshAnswer) return undefined;
        refreshRequests.push(request);
        return options.refreshAnswer();
      },
    });
    auth = new FakeSupabaseAuth(session.accessToken);
    proxy = await startRecordingProxy();
    await offline.setup();
    const fake = github;
    if (!fake) throw new Error("The fake GitHub was not created");
    const gitLog = installGitCredentialProbe(worker);

    for (const key of Object.keys(worker.env)) {
      // The connection must be the only credential and the only source of the
      // commit identity; the fixture seeded its repository with these already.
      if (/^(GITHUB_TOKEN$|GH_TOKEN$|GITHUB_APP_|GIT_(AUTHOR|COMMITTER)_)/.test(key)) {
        delete worker.env[key];
      }
    }
    Object.assign(worker.env, proxyEnvironment(proxy.url), {
      // supabase-js retries an unreachable refresh for about 25 s.
      BUN_OPTIONS: options.expiredSession
        ? `${PRELOADS} --preload ${FAST_AUTH_BACKOFF_PRELOAD}`
        : PRELOADS,
      E2E_SUPABASE_URL: auth.url,
      WORKER_RELAY_URL: relay.url,
    });
    const sessionPath = join(worker.workspaceDir, "state", "code", ".auth-session.json");
    storeSession(sessionPath, session, sessionSeconds);

    const forms = () => secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
    const leaks = (text: string) => forms().some((form) => text.includes(form));
    const detail = () =>
      redactSecrets(
        [
          `runs: ${JSON.stringify(worker.runRecords())}`,
          `relay connect: ${JSON.stringify(relay?.connectRequests)}`,
          `github: ${JSON.stringify(fake.requests.slice(-25))}`,
          `git: ${existsSync(gitLog) ? readFileSync(gitLog, "utf8") : ""}`,
          worker.tail(),
        ].join("\n"),
        forms(),
      );

    await body({
      worker,
      github: fake,
      relay,
      auth,
      refreshRequests,
      user: options.user,
      seedCredential(tokens) {
        secrets.push(tokens.accessToken, ...(tokens.refreshToken ? [tokens.refreshToken] : []));
        writeGitHubOAuthCredential(worker.workspaceDir, {
          version: 1,
          ...tokens,
          userId: options.user.id,
          login: options.user.login,
          clientId: CLIENT_ID,
        });
      },
      async runTask() {
        const added = await worker.addTask({
          title: "Expand the greeting",
          body: "Change the greeting to Hello, world! and run bun test.",
        });
        worker.start();
        await worker.waitForReady();
        const { task, runs } = await worker.waitForSettled(added.id, 90_000);
        expect(runs, detail()).toHaveLength(1);
        return { task, run: runs[0]!, branch: `feature/${task.task_key}` };
      },
      gitProbes: () =>
        readFileSync(gitLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [subcommand = "", password = ""] = line.split(" ");
            return { subcommand, password };
          }),
      headCommit: (branch, format) =>
        checkedCommand(
          [
            "git",
            "--git-dir",
            worker.remote,
            "log",
            "-1",
            `--format=${format}`,
            `refs/heads/${branch}`,
          ],
          worker.root,
          worker.env,
        ),
      dashboardBodies: (runId) => dashboardBodies(worker, runId),
      expectNoSecrets(...texts) {
        const exempt = new Set([githubCredentialPath(worker.workspaceDir), sessionPath]);
        const files = readdirSync(worker.root, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .filter((path) => !exempt.has(path));
        // Booleans and paths only, so a failure cannot print a token.
        expect([worker.logs, ...texts].map(leaks)).not.toContain(true);
        expect(files.filter((path) => leaks(readFileSync(path, "latin1")))).toEqual([]);
      },
      detail,
    });

    expect(fake.unexpectedRequests, detail()).toEqual([]);
    expect(relay.unexpectedRequests, detail()).toEqual([]);
    expect(proxy.requests(), detail()).toEqual([]);
  } catch (error) {
    failure = error;
  }
  failure = await releaseAll(
    [
      ["worker and fake GitHub", () => offline.dispose()],
      ["fake relay", async () => await relay?.cleanup()],
      ["fake Supabase auth", () => auth?.stop()],
      ["recording proxy", async () => await proxy?.close()],
    ],
    failure,
    secrets,
  );
  if (failure) throw failure;
}
