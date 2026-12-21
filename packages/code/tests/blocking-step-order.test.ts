import { describe, expect, test } from "bun:test";
import { readinessBlockers } from "../src/lib/init/worker-init-readiness-blockers";
import { blockingSteps } from "../src/lib/observability/blocking-step-order";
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
    const blockers = readinessBlockers([repo, credential, entitlement], undefined);
    expect(blockers).toHaveLength(2);
    expect(blockers[0].text).toStartWith("Automation entitlement: Sign in to start");
    expect(blockers[1].text).toStartWith(
      "Repository access / GitHub credential: After signing in, run `devintern worker connect github`",
    );
    expect(blockers[1].linear).toBe(true);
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
