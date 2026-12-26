/**
 * Free for public repositories on the built CLI's `webhook serve`: a signed-in
 * account with no paid license starts the listener only on a public repository,
 * and only people with write access reach the agent.
 *
 * GitHub, the sign-in service, and the license server are loopback fakes.
 */

import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { freePort } from "../../helpers/free-port";
import { GitHubStandaloneScenario } from "../../helpers/github-standalone-scenario";
import {
  BOT_MENTION,
  GitHubWebhookScenario,
  QUIET_PERIOD_MS,
} from "../../helpers/github-webhook-scenario";
import { agentInvocations } from "../../helpers/gitlab-webhook-scenario";
import { newSession, PAID, storeSession } from "../../helpers/signed-in-worker";
import { startFakeLicenseServer } from "../../providers/fake-license";
import type { EntitlementAnswer, FakeLicenseServer } from "../../providers/fake-license";
import { FakeSupabaseAuth } from "../../providers/fake-supabase-auth";

const cliTest = test.skipIf(!existsSync(cliPath));

const FREE: EntitlementAnswer = {
  kind: "verdict",
  body: { entitled: true, source: "public-repos" },
};

const PRELOADS = [
  "github-api-redirect-preload.cjs",
  "supabase-redirect-preload.cjs",
  "license-api-redirect-preload.cjs",
]
  .map((name) => `--preload ${resolve(import.meta.dir, "../../helpers", name)}`)
  .join(" ");

let release: Array<() => unknown> = [];

afterEachCleanup(async () => {
  const pending = release.reverse();
  release = [];
  for (const step of pending) await step();
});

interface Services {
  license: FakeLicenseServer;
  env: Record<string, string>;
  /** Store the session the CLI reads from the workspace in `env`. */
  signIn: (env: Record<string, string | undefined>) => void;
  /** Change what the license server answers for that session. */
  answer: (next: EntitlementAnswer) => void;
}

/** Sign-in and license fakes answering `answer` for one stored session. */
async function services(answer: EntitlementAnswer): Promise<Services> {
  const license = await startFakeLicenseServer("e2e-unused-license-key");
  release.push(() => license.close());
  const session = newSession([]);
  const auth = new FakeSupabaseAuth(session.accessToken);
  release.push(() => auth.stop());
  license.answerCheck(session.accessToken, answer);
  return {
    license,
    env: {
      DEVINTERN_SKIP_LICENSE_CHECK: "0",
      BUN_OPTIONS: PRELOADS,
      E2E_SUPABASE_URL: auth.url,
      E2E_DEVINTERN_URL: license.websiteUrl,
    },
    signIn: (env) =>
      storeSession(
        join(env.DEVINTERN_WORKSPACE_DIR!, "state", "code", ".auth-session.json"),
        session,
      ),
    answer: (next) => license.answerCheck(session.accessToken, next),
  };
}

cliTest(
  "the free listener runs a public repository and only feeds the agent writers' text",
  async () => {
    const { license, env, signIn } = await services(FREE);
    const s = new GitHubWebhookScenario();
    release.push(() => s.dispose());
    await s.open({
      env,
      prepare: () => {
        s.github.repoPrivate = false;
        signIn(s.standalone.env);
      },
    });
    expect(s.server.stdout).toContain("Free for public repositories");
    s.github.readOnlyLogins.add("outsider");
    const marker = () => `E2EPROMPTMARKER${randomBytes(6).toString("hex").toUpperCase()}`;
    const outsider = { login: "outsider", type: "User" };
    const invocations = () => agentInvocations(s.standalone.invocationsPath);

    // An outsider's inline mention does not start a run off a writer's plain review.
    s.github.addReviewComment(
      `${BOT_MENTION} do this ${marker()}`,
      "src/greeting.ts",
      undefined,
      outsider,
    );
    const ignored = await s.deliver(
      "pull_request_review",
      s.reviewPayload({ state: "commented", body: "Looks fine." }),
    );
    expect(ignored.status, s.diagnostics()).toBe(200);
    await s.waitFor("the delivery to settle", () => s.deliverySettled(ignored.deliveryId));
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(invocations(), s.diagnostics()).toEqual([]);

    // A writer's mention runs once, on the writer's text only.
    const wanted = marker();
    s.github.addReviewComment(`E2E_REVIEW_GREETING ${wanted}`, "src/greeting.ts");
    const run = await s.deliver("pull_request_review", s.reviewPayload({ reviewId: 9002 }));
    await s.waitFor("the delivery to settle", () => s.deliverySettled(run.deliveryId));
    expect(invocations(), s.diagnostics()).toEqual([{ mode: "review", promptMarkers: [wanted] }]);
    expect(license.requests().every((request) => request.publicRepos)).toBe(true);
  },
  180_000,
);

cliTest(
  "the free listener refuses a repository that is not public; a paid one does not",
  async () => {
    const free = await services(FREE);
    const s = new GitHubStandaloneScenario();
    release.push(() => s.dispose());
    await s.open();
    const serve = async (env: Record<string, string>) =>
      s.run(["webhook", "serve", "--host", "127.0.0.1", "--port", String(await freePort())], {
        ...env,
        WEBHOOK_SECRET: "e2e-webhook-secret",
      });

    // Nobody signed in: denied as before.
    const signedOut = await serve(free.env);
    expect(signedOut.exitCode, s.output(signedOut)).toBe(1);
    expect(signedOut.stderr).toContain("sign in if your account already holds one");
    expect(signedOut.stdout).not.toContain("Server listening on");

    free.signIn(s.env);
    for (const [repoPrivate, reason] of [
      [true, "private repository"],
      [undefined, "visibility unknown"],
    ] as const) {
      s.github.repoPrivate = repoPrivate;
      const denied = await serve(free.env);
      expect(denied.exitCode, s.output(denied)).toBe(1);
      expect(denied.stderr).toContain(`"${s.github.slug}" needs a Solo or Team license`);
      expect(denied.stderr).toContain(reason);
      expect(denied.stdout).not.toContain("Server listening on");
    }

    // A paid plan covers the same private repository; the missing webhook secret
    // ends the run after the license gate, so nothing keeps listening.
    s.github.repoPrivate = true;
    free.answer(PAID);
    const started = await s.run(["webhook", "serve"], free.env);
    expect(started.stdout, s.output(started)).toContain("Entitlement confirmed via DevIntern Team");
    expect(started.stderr).toContain("WEBHOOK_SECRET");
    expect(started.stderr).not.toContain("needs a Solo or Team license");
  },
  180_000,
);
