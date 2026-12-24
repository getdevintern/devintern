/**
 * What each `action` row asks a person for, and that every place that words it
 * (doctor summary, JSON next steps, wizard blockers, setup closing line) agrees.
 * The rows come from the real check producers where those are exported.
 */

import { describe, expect, test } from "bun:test";

import {
  githubAuthorizeStep,
  missingGitHubPrCredentialCheck,
} from "../src/lib/observability/github-credential-check";
import { needsDevInternSession, personStepOf } from "../src/lib/observability/person-step";
import { jiraConnectStep } from "../src/lib/observability/jira-credential-check";
import { linearReauthorizeStep } from "../src/lib/observability/linear-credential-check";
import { blockingSteps } from "../src/lib/observability/blocking-step-order";
import { blockerNextSteps, setupStateFor } from "../src/lib/observability/readiness-json";
import type { ReadinessCheck } from "../src/lib/observability/readiness";
import { entitlementCheck } from "../src/lib/observability/worker-entitlement";
import { readinessBlockers } from "../src/lib/init/worker-init-readiness-blockers";
import { emptyInitReport } from "../src/lib/init/worker-init-noninteractive";
import type { NonInteractiveInitReport } from "../src/lib/init/worker-init-noninteractive";
import { renderNonInteractiveReport } from "../src/lib/init/worker-init-noninteractive-text";

const signIn = entitlementCheck(
  { valid: false, source: "none", message: "not signed in", signInRequired: true },
  "devintern worker login",
  "",
);
const agent: ReadinessCheck = {
  id: "harness",
  label: "Agent harness",
  status: "action",
  detail: "claude-code: installed but not signed in",
  hint: "Sign in as the user the worker runs as",
};
const credentials = (nextStep: ReadinessCheck["nextStep"]): ReadinessCheck => ({
  id: "credentials",
  label: "Tracker credentials",
  status: "action",
  detail: "not connected yet",
  hint: "Connect it",
  nextStep,
});
const linear = credentials(linearReauthorizeStep());
const jira = credentials(jiraConnectStep());
const githubIssues: ReadinessCheck = {
  ...credentials(githubAuthorizeStep()),
  hint: "Run `devintern worker connect github` to sign in with GitHub, or set GITHUB_TOKEN in .env",
};
const repoRow = (support: "yes" | "no") =>
  missingGitHubPrCredentialCheck("app", "", {
    githubOAuthSupport: async () => support,
    offline: false,
    processEnv: {},
    workspaceDir: "/tmp/no-such-workspace",
  });
const repo = await repoRow("yes");
const repoWithToken = await repoRow("no");

const stepIds = (checks: ReadinessCheck[]) =>
  blockerNextSteps(checks, {
    workspaceDir: "/tmp/no-such-workspace",
    env: {},
    which: () => null,
  }).map((step) => step.id);

function closingLine(checks: ReadinessCheck[], tracker: string): string {
  const report: NonInteractiveInitReport = {
    ...emptyInitReport("/tmp/no-such-workspace"),
    result: "action_required",
    persisted: true,
    tracker,
    checks: checks.map((check) => ({
      name: check.id,
      label: check.label,
      status: "action",
      message: check.detail ?? "",
    })),
    nextSteps: blockerNextSteps(checks, { workspaceDir: "/tmp/no-such-workspace", env: {} }),
  };
  return renderNonInteractiveReport(report).at(-1)!;
}

describe("every surface words an action row the same way", () => {
  test.each([
    ["sign-in", signIn, "jira", "signing in", "sign in to begin", {}],
    [
      "agent sign-in",
      agent,
      "jira",
      "signing in the agent",
      "sign the agent CLI in",
      { agent: true },
    ],
    ["Linear", linear, "linear", "connecting Linear", "connect Linear", { linear: true }],
    ["Jira", jira, "jira", "connecting Jira", "connect Jira", { linear: true }],
    [
      "GitHub Issues",
      githubIssues,
      "github",
      "connecting GitHub",
      "connect GitHub",
      { linear: true },
    ],
    ["GitHub PRs", repo, "markdown", "connecting GitHub", "connect GitHub", { linear: true }],
    [
      "GitHub PR token",
      repoWithToken,
      "markdown",
      "connecting GitHub",
      "connect GitHub",
      { linear: true },
    ],
  ])("%s", (_name, check, tracker, summary, closing, flags) => {
    expect(setupStateFor([check]).summary).toBe(`only ${summary} is left; nothing is broken.`);
    expect(closingLine([check], tracker)).toContain(closing);
    const { linear, agent } = readinessBlockers([check], undefined)[0];
    expect({ linear, agent }).toEqual({ linear: undefined, agent: undefined, ...flags });
  });

  test("the DevIntern sign-in comes before every step that needs its session", () => {
    expect(stepIds([linear, repo, agent, signIn])).toEqual([
      "sign-in-agent",
      "sign-in",
      "linear_authorize",
      "github_authorize",
    ]);
    expect(stepIds([jira, signIn])).toEqual(["sign-in", "jira_authorize"]);
    // Setting a token needs no session, so its step keeps its place.
    expect(stepIds([repoWithToken, signIn])).toEqual(["fix-credentials", "sign-in"]);
  });

  test("the text steps lead with the sign-in only when GitHub sign-in is left", () => {
    const ids = (checks: ReadinessCheck[]) =>
      blockingSteps(checks).map((step) => step.checks[0].id);
    expect(ids([repo, signIn])).toEqual(["entitlement", "repo"]);
    expect(ids([repoWithToken, signIn])).toEqual(["repo", "entitlement"]);
    expect(ids([linear, signIn])).toEqual(["credentials", "entitlement"]);
  });
});

describe("personStepOf", () => {
  test("only an action row asks a person for something", () => {
    for (const status of ["ok", "warn", "fail", "skipped"]) {
      expect(personStepOf({ ...signIn, status })).toBeUndefined();
      expect(personStepOf({ ...jira, status })).toBeUndefined();
    }
    expect(personStepOf({ id: "query", status: "action" })).toBeUndefined();
  });

  test("a credentials row takes its target from its step, then from the tracker", () => {
    const row = { id: "credentials", status: "action" };
    expect(personStepOf(jira, "linear")).toEqual({ kind: "connect", target: "jira" });
    expect(personStepOf(row, "linear")).toEqual({ kind: "connect", target: "linear" });
    expect(personStepOf(row, "asana")).toEqual({ kind: "connect", target: undefined });
  });

  test("connect steps need the DevIntern session, token and agent steps do not", () => {
    const ids = ["github_authorize", "jira_authorize", "linear_authorize", "sentry_authorize"];
    expect(ids.filter((id) => !needsDevInternSession(id))).toEqual([]);
    expect(["fix-credentials", "sign-in-agent", "sign-in"].filter(needsDevInternSession)).toEqual(
      [],
    );
  });
});
