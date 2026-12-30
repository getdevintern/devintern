import { describe, expect, test } from "bun:test";
import {
  readinessBlockers,
  withSessionSignIn,
} from "../src/lib/init/worker-init-readiness-blockers";
import { blockingSteps } from "../src/lib/observability/blocking-step-order";
import { githubAuthorizeStep } from "../src/lib/observability/github-credential-check";
import { linearReauthorizeStep } from "../src/lib/observability/linear-credential-check";
import type { ReadinessCheck } from "../src/lib/observability/readiness";
import { workerDoctorClosingLine } from "../src/lib/observability/worker-readiness";

const CONNECT =
  "Run `devintern worker connect github` to sign in with GitHub, or set GITHUB_TOKEN in ~/.devintern/.env";
const SIGN_IN = "Sign in to start your free 14-day Worker Pilot: `devintern worker login`";

const repo: ReadinessCheck = {
  id: "repo",
  label: "Repository access",
  status: "action",
  hint: CONNECT,
};
const credential: ReadinessCheck = {
  id: "github-credential",
  label: "GitHub credential",
  status: "action",
  hint: CONNECT,
};
const entitlement: ReadinessCheck = {
  id: "entitlement",
  label: "Automation entitlement",
  status: "action",
  hint: SIGN_IN,
};

describe("blocking step order", () => {
  test("sign-in leads, connect GitHub shows once and no longer says it signs in", () => {
    const steps = blockingSteps([repo, credential, entitlement]);
    expect(steps.map((step) => step.checks.map((check) => check.id))).toEqual([
      ["entitlement"],
      ["repo", "github-credential"],
    ]);
    expect(steps[1].text).toStartWith("After signing in, run `devintern worker connect github`");
    expect(steps[1].text).not.toContain("to sign in with GitHub");
  });

  test("without a pending sign-in the connect hint is unchanged", () => {
    const steps = blockingSteps([repo, credential]);
    expect(steps).toHaveLength(1);
    expect(steps[0].text).toBe(CONNECT);
  });

  test("wizard blockers: one line per step, sign-in first", () => {
    const nextStep = githubAuthorizeStep();
    const blockers = readinessBlockers(
      [{ ...repo, nextStep }, { ...credential, hint: `${CONNECT}.`, nextStep }, entitlement],
      undefined,
      { envPath: "~/.devintern/.env" },
    );
    expect(blockers.map((blocker) => blocker.text)).toEqual([
      "Sign in: `devintern worker login github`",
      "Connect GitHub so it can open pull requests: `devintern worker connect github` " +
        "(or set GITHUB_TOKEN in ~/.devintern/.env)",
    ]);
    expect(blockers[1].linear).toBe(true);
  });

  test("wizard blockers: the sign-in also comes before connecting a tracker", () => {
    const linear: ReadinessCheck = {
      id: "credentials",
      label: "Tracker credentials",
      status: "action",
      hint: "Run `devintern worker connect linear` (a Linear workspace admin approves)",
      nextStep: linearReauthorizeStep(),
    };
    expect(readinessBlockers([linear, entitlement], undefined).map(({ text }) => text)).toEqual([
      "Sign in: `devintern worker login github`",
      "Connect Linear: run `devintern worker connect linear` (a Linear workspace admin approves)",
    ]);
  });

  test("wizard blockers: a tracker's command comes first, its token in brackets", () => {
    const command = "devintern worker connect linear --team a";
    const linear: ReadinessCheck = {
      id: "credentials",
      label: "Tracker credentials",
      status: "action",
      hint: `Run \`${command}\` (a Linear workspace admin approves), or set LINEAR_API_KEY in /ws/.env`,
      nextStep: linearReauthorizeStep(),
    };
    expect(readinessBlockers([linear], undefined)[0].text).toBe(
      `Connect Linear: \`${command}\` (or set LINEAR_API_KEY in /ws/.env)`,
    );
  });

  test("wizard blockers: failures keep their check label and stay apart from the steps", () => {
    const failed: ReadinessCheck = {
      id: "config",
      label: "Workspace config",
      status: "fail",
      hint: "Fix it",
    };
    expect(readinessBlockers([failed, entitlement], undefined)).toEqual([
      { text: "Workspace config: Fix it", action: false },
      { text: "Sign in: `devintern worker login github`", action: true, signIn: true },
    ]);
  });

  test("a connect step without a session gets a sign-in step first", () => {
    const connect = readinessBlockers([{ ...repo, nextStep: githubAuthorizeStep() }], undefined);
    const login = "devintern worker login github";
    expect(withSessionSignIn(connect, login).map(({ text }) => text)).toEqual([
      `Sign in: \`${login}\``,
      connect[0].text,
    ]);
    // Setting a token needs no session.
    const token = readinessBlockers([{ ...repo, hint: "Set GITHUB_TOKEN" }], undefined);
    expect(withSessionSignIn(token, login)).toEqual(token);
  });

  test("doctor closing line numbers the steps without run-on text", () => {
    const checks = [repo, credential, entitlement];
    const line = workerDoctorClosingLine(checks, {
      hasFailures: false,
      hasWarnings: false,
      hasActions: true,
    });
    expect(line).toStartWith(
      "👉 Setup is fine; 2 steps left before the worker can start. 1) Sign in to start",
    );
    expect(line).toContain("  2) After signing in, run `devintern worker connect github`");
    expect(line.match(/worker connect github/g)).toHaveLength(1);
  });

  test("sign-in alone is unchanged", () => {
    const line = workerDoctorClosingLine([entitlement], {
      hasFailures: false,
      hasWarnings: false,
      hasActions: true,
    });
    expect(line).toBe(`👉 Setup is fine; one step left before the worker can start. ${SIGN_IN}`);
  });
});
