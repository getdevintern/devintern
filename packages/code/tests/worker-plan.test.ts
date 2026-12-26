import { describe, expect, test } from "bun:test";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import {
  deriveWorkerPlan,
  detectAgentAccount,
  harnessChain,
  renderWorkerPlan,
} from "../src/lib/observability/worker-plan";
import type { WorkerPlanInput } from "../src/lib/observability/worker-plan";

const BASE = `
[defaults]
tracker = "jira"
task_query = "project = ABC AND status = 'To Do'"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"
`;

function input(toml: string, overrides: Partial<WorkerPlanInput> = {}): WorkerPlanInput {
  const env = overrides.env ?? { GITHUB_TOKEN: "ghp_secret" };
  const config = parseWorkspaceConfig(toml, "workspace.toml");
  return {
    config,
    env,
    repoEnvs: Object.fromEntries(config.repos.map((repo) => [repo.name, env])),
    relay: { usesHostedApp: false, routedSlugs: [] },
    accounts: [],
    platform: "linux",
    ...overrides,
  };
}

describe("deriveWorkerPlan", () => {
  test("summarizes work sources, default limits, and GitHub follow-ups with a token", () => {
    const plan = deriveWorkerPlan(input(BASE));
    expect(plan.work.trackerSources).toEqual([
      { tracker: "jira", query: "project = ABC AND status = 'To Do'" },
    ]);
    expect(plan.work.taskArgs).toEqual(["--create-pr"]);
    const [repo] = plan.repos;
    expect(repo).toMatchObject({
      name: "api",
      host: "github",
      project: "acme/api",
      credential: "GITHUB_TOKEN",
      events: "polling",
    });
    expect(repo?.openPrs.enabled).toBe(true);
    expect(repo?.reviewFeedback.enabled).toBe(true);
    expect(repo?.mentions.enabled).toBe(true);
    expect(repo?.conflictResolution).toEqual({
      enabled: true,
      reason: "conflict_resolution = auto",
    });
    expect(repo?.ciFixes).toEqual({ enabled: false, reason: "ci_failure_fix = false" });
    expect(repo?.autoMerge).toEqual({ enabled: false, reason: "auto_merge = false" });
    expect(plan.limits).toMatchObject({
      maxConcurrency: 1,
      maxConcurrencyPerRepo: 1,
      agentStartMaxAttempts: 5,
      agentTimeoutMinutes: 60,
      quietHours: null,
      dailyCaps: { maxRunsPerDay: null, maxAgentMinutesPerDay: null },
      usageLimits: "detected-and-waited-out",
    });
    expect(plan.limits.memory.enforced).toBe(true);
  });

  test("no GITHUB_TOKEN turns off PRs and every follow-up, with the reason", () => {
    const plan = deriveWorkerPlan(input(BASE, { env: {} }));
    const [repo] = plan.repos;
    expect(repo?.openPrs).toEqual({
      enabled: false,
      reason: "no GITHUB_TOKEN or GitHub App credentials",
    });
    expect(repo?.missingCredential).toBe("no GITHUB_TOKEN");
    for (const key of [
      "reviewFeedback",
      "mentions",
      "ciFixes",
      "conflictResolution",
      "autoMerge",
    ]) {
      expect(repo?.[key as "mentions"]).toEqual({ enabled: false, reason: "no GITHUB_TOKEN" });
    }
    const text = renderWorkerPlan(plan).join("\n");
    expect(text).toContain("– no PRs: no GITHUB_TOKEN or GitHub App credentials");
    expect(text).toContain(
      "– no review, @mention, CI, conflict or auto-merge handling: no GITHUB_TOKEN",
    );
  });

  test("a custom GitHub App opens PRs but does not drive follow-ups on a relay-paired worker", () => {
    const env = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY_PATH: "/k.pem" };
    const direct = deriveWorkerPlan(input(BASE, { env })).repos[0];
    expect(direct?.mentions.enabled).toBe(true);
    const relayed = deriveWorkerPlan(
      input(BASE, { env, relay: { usesHostedApp: true, routedSlugs: ["acme/api"] } }),
    ).repos[0];
    expect(relayed?.openPrs.enabled).toBe(true);
    expect(relayed?.mentions.enabled).toBe(false);
    expect(relayed?.missingCredential).toContain("no GITHUB_TOKEN");
  });

  test("automation-only workspace: no --create-pr, PRs only from open_pr automations", () => {
    const toml = `
[workspace]
ci_failure_fix = true
auto_merge = true
conflict_resolution = "disabled"

[defaults]
tracker = "jira"
worker_task_args = "--auto-review"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"

[[automations]]
id = "lint"
enabled = true
prompt = "fix lint"
interval = "1d"
repo = "api"
open_pr = true

[[automations]]
id = "report"
enabled = true
prompt = "write a report"
interval = "1d"
repo = "api"
`;
    const plan = deriveWorkerPlan(input(toml));
    expect(plan.work.trackerSources).toEqual([]);
    expect(plan.work.automations).toEqual({ total: 2, enabled: 2, openPr: 1 });
    const [repo] = plan.repos;
    expect(repo?.openPrs).toEqual({ enabled: true, reason: "1 automation with open_pr = true" });
    expect(repo?.ciFixes.enabled).toBe(true);
    expect(repo?.autoMerge.enabled).toBe(true);
    expect(repo?.conflictResolution).toEqual({
      enabled: false,
      reason: "conflict_resolution = disabled",
    });

    const noPr = deriveWorkerPlan(input(toml.replace("open_pr = true", "open_pr = false")))
      .repos[0];
    expect(noPr?.openPrs.enabled).toBe(false);
    expect(noPr?.openPrs.reason).toContain("no --create-pr");
  });

  test("one-repo workspace: an open_pr automation without repo counts for the only repo", () => {
    const toml = `
[defaults]
tracker = "jira"
worker_task_args = "--auto-review"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"

[[automations]]
id = "lint"
enabled = true
prompt = "fix lint"
interval = "1d"
open_pr = true
`;
    const plan = deriveWorkerPlan(input(toml));
    expect(plan.work.automations.openPr).toBe(1);
    expect(plan.repos[0]?.openPrs).toEqual({
      enabled: true,
      reason: "1 automation with open_pr = true",
    });
    const text = renderWorkerPlan(plan).join("\n");
    expect(text).toContain("✓ opens PRs (1 automation with open_pr = true)");
    expect(text).not.toContain("no PRs");
  });

  test("multi-repo workspace: an open_pr automation counts only for its own repo", () => {
    const toml = `
[defaults]
tracker = "jira"
worker_task_args = "--auto-review"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[[automations]]
id = "lint"
enabled = true
prompt = "fix lint"
interval = "1d"
repo = "web"
open_pr = true
`;
    const plan = deriveWorkerPlan(input(toml));
    expect(plan.repos.find((r) => r.name === "api")?.openPrs.enabled).toBe(false);
    expect(plan.repos.find((r) => r.name === "web")?.openPrs.enabled).toBe(true);
  });

  test("--create-pr=<value> enables PRs unless the value is false", () => {
    const withArgs = (args: string) =>
      deriveWorkerPlan(
        input(BASE.replace("[defaults]", `[defaults]\nworker_task_args = "${args}"`)),
      ).repos[0]?.openPrs;
    expect(withArgs("--create-pr=true")).toEqual({
      enabled: true,
      reason: "worker_task_args has --create-pr",
    });
    expect(withArgs("--create-pr")?.enabled).toBe(true);
    expect(withArgs("--create-pr=false")?.enabled).toBe(false);
  });

  test("relay-routed repos report relay delivery", () => {
    const plan = deriveWorkerPlan(
      input(BASE, { relay: { usesHostedApp: true, routedSlugs: ["acme/api"] } }),
    );
    expect(plan.repos[0]?.events).toBe("relay");
    expect(renderWorkerPlan(plan).join("\n")).toContain("events via relay, polling as fallback");
  });

  test("GitLab repos need the experimental code host and never handle mentions or auto-merge", () => {
    const toml = `
[defaults]
tracker = "jira"
task_query = "project = ABC"

[[repos]]
name = "web"
remote = "https://gitlab.com/acme/web.git"
`;
    const disabled = deriveWorkerPlan(input(toml, { env: {} })).repos[0];
    expect(disabled?.host).toBe("gitlab");
    expect(disabled?.missingCredential).toBe("DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST is not set");
    const noToken = deriveWorkerPlan(
      input(toml, { env: { DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true" } }),
    ).repos[0];
    expect(noToken?.missingCredential).toBe("no GITLAB_CODE_HOST_TOKEN");
    const enabled = deriveWorkerPlan(
      input(toml, {
        env: { DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true", GITLAB_CODE_HOST_TOKEN: "t" },
      }),
    ).repos[0];
    expect(enabled?.openPrs.enabled).toBe(true);
    expect(enabled?.reviewFeedback.enabled).toBe(true);
    expect(enabled?.mentions).toEqual({ enabled: false, reason: "not supported on GitLab" });
    expect(enabled?.autoMerge.enabled).toBe(false);
  });

  test("limits read env overrides, the memory budget, and quiet hours", () => {
    const toml = `${BASE}
[workspace.execution]
isolation = "best_effort_host"
max_concurrency = 3
max_concurrency_per_repo = 2
max_runs_per_day = 20
max_agent_minutes_per_day = 480

[worker.schedule]
active = ["09:00-18:00"]
timezone = "Europe/Berlin"
`;
    const plan = deriveWorkerPlan(
      input(toml, {
        env: {
          GITHUB_TOKEN: "x",
          DEVINTERN_AGENT_START_MAX_ATTEMPTS: "2",
          AGENT_HARNESS_TIMEOUT_MINUTES: "90",
        },
        platform: "darwin",
      }),
    );
    expect(plan.limits).toMatchObject({
      maxConcurrency: 3,
      maxConcurrencyPerRepo: 2,
      agentStartMaxAttempts: 2,
      agentTimeoutMinutes: 90,
      quietHours: { active: ["09:00-18:00"], blocked: [], timezone: "Europe/Berlin" },
      dailyCaps: { maxRunsPerDay: 20, maxAgentMinutesPerDay: 480 },
    });
    expect(plan.limits.memory.enforced).toBe(false);
    const text = renderWorkerPlan(plan).join("\n");
    expect(text).toContain("3 concurrent jobs, 2 per repo");
    expect(text).toContain("quiet hours: picks up work only 09:00-18:00 (Europe/Berlin)");
    expect(text).toContain(
      "at most 20 runs and 480 agent minutes per day (then new jobs wait until midnight)",
    );
  });

  test("states max_open_prs for the repositories that enforce it", () => {
    const toml = `
[defaults]
tracker = "jira"
task_query = "project = ABC"
max_open_prs = 2

[[repos]]
name = "backend"
remote = "https://github.com/acme/backend.git"

[[repos]]
name = "frontend"
remote = "https://github.com/acme/frontend.git"
max_open_prs = 0

[[repos]]
name = "legacy"
remote = "https://bitbucket.org/acme/legacy.git"
`;
    const plan = deriveWorkerPlan(input(toml));
    expect(plan.limits.openPrs).toEqual({ backend: 2 });
    expect(renderWorkerPlan(plan).join("\n")).toContain(
      "no daily cap; open pull requests: at most 2 in backend (then new tickets wait); usage",
    );

    const unlimited = deriveWorkerPlan(input(BASE));
    expect("openPrs" in unlimited.limits).toBe(false);
    expect(renderWorkerPlan(unlimited).join("\n")).not.toContain("open pull requests");
  });

  describe("max_open_prs without a GitHub token", () => {
    const toml = `${BASE}max_open_prs = 2\n`;
    const app = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY_PATH: "/key.pem" };
    const hosted = { usesHostedApp: true, routedSlugs: ["acme/api"] };
    const openPrs = (overrides: Partial<WorkerPlanInput>) => {
      const plan = deriveWorkerPlan(input(toml, overrides));
      const listed = renderWorkerPlan(plan).join("\n").includes("open pull requests: at most 2");
      expect(listed).toBe(plan.limits.openPrs !== undefined);
      return plan.limits.openPrs;
    };

    test("is stated with a custom GitHub App and no relay", () => {
      expect(openPrs({ env: app })).toEqual({ api: 2 });
      // The App comes from the worker's environment, not the repository's.
      expect(openPrs({ env: app, repoEnvs: { api: {} } })).toEqual({ api: 2 });
    });

    test("is left out where the worker ignores it", () => {
      expect(openPrs({ env: {}, relay: hosted })).toBeUndefined();
      expect(openPrs({ env: app, relay: hosted })).toBeUndefined();
      expect(openPrs({ env: {}, repoEnvs: { api: app } })).toBeUndefined();
      expect(openPrs({ env: {} })).toBeUndefined();
    });
  });

  test("text output stays compact and never prints secret values", () => {
    const plan = deriveWorkerPlan(
      input(BASE, {
        accounts: [detectAgentAccount("claude-code", { ANTHROPIC_API_KEY: "sk-ant-secret" })],
      }),
    );
    const lines = renderWorkerPlan(plan);
    expect(lines.length).toBeLessThanOrEqual(15);
    const text = lines.join("\n");
    expect(text).not.toContain("ghp_secret");
    expect(text).not.toContain("sk-ant-secret");
    expect(text).toContain("claude-code account: API key (ANTHROPIC_API_KEY)");
    expect(JSON.stringify(plan)).not.toContain("secret");
  });
});

describe("harnessChain", () => {
  test("defaults to claude-code and resolves names in order", () => {
    expect(harnessChain(undefined)).toEqual(["claude-code"]);
    expect(harnessChain(" codex , claude-code ")).toEqual(["codex", "claude-code"]);
  });
});

describe("detectAgentAccount", () => {
  const files = (map: Record<string, string>) => (path: string) => map[path];

  test("codex: ChatGPT login from auth.json", () => {
    const read = files({
      "/h/.codex/auth.json": JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { refresh_token: "r" },
      }),
    });
    expect(detectAgentAccount("codex", {}, { home: "/h", read })).toEqual({
      harness: "codex",
      type: "chatgpt",
      source: "~/.codex/auth.json",
    });
    expect(detectAgentAccount("codex", { OPENAI_API_KEY: "sk" }, { home: "/h", read }).note).toBe(
      "OPENAI_API_KEY is also set",
    );
  });

  test("codex: legacy auth.json with tokens and no auth_mode is a ChatGPT login", () => {
    const read = files({
      "/h/.codex/auth.json": JSON.stringify({
        OPENAI_API_KEY: null,
        tokens: { access_token: "a" },
      }),
    });
    expect(detectAgentAccount("codex", {}, { home: "/h", read }).type).toBe("chatgpt");
  });

  test("codex: API key in auth.json, in CODEX_API_KEY, or only in OPENAI_API_KEY", () => {
    const read = files({
      "/h/.codex/auth.json": JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk" }),
    });
    expect(detectAgentAccount("codex", {}, { home: "/h", read }).type).toBe("api-key");
    expect(detectAgentAccount("codex", { CODEX_API_KEY: "k" }, { home: "/h", read })).toEqual({
      harness: "codex",
      type: "api-key",
      source: "CODEX_API_KEY",
    });
    expect(
      detectAgentAccount("codex", { OPENAI_API_KEY: "k" }, { home: "/h", read: files({}) }),
    ).toEqual({ harness: "codex", type: "api-key", source: "OPENAI_API_KEY" });
    expect(detectAgentAccount("codex", {}, { home: "/h", read: files({}) }).type).toBe("unknown");
  });

  test("codex honours CODEX_HOME", () => {
    const read = files({ "/c/auth.json": JSON.stringify({ auth_mode: "chatgpt" }) });
    expect(detectAgentAccount("codex", { CODEX_HOME: "/c" }, { home: "/h", read })).toMatchObject({
      type: "chatgpt",
      source: "/c/auth.json",
    });
  });

  test("claude-code: API key beats a subscription login; subscription from credentials file", () => {
    const read = files({
      "/h/.claude/.credentials.json": JSON.stringify({ claudeAiOauth: { accessToken: "a" } }),
    });
    expect(detectAgentAccount("claude-code", {}, { home: "/h", read })).toEqual({
      harness: "claude-code",
      type: "subscription",
      source: "~/.claude/.credentials.json",
    });
    expect(
      detectAgentAccount("claude-code", { ANTHROPIC_API_KEY: "k" }, { home: "/h", read }).type,
    ).toBe("api-key");
    expect(
      detectAgentAccount(
        "claude-code",
        { CLAUDE_CODE_OAUTH_TOKEN: "t" },
        { home: "/h", read: files({}) },
      ),
    ).toMatchObject({ type: "subscription", source: "CLAUDE_CODE_OAUTH_TOKEN" });
    expect(
      detectAgentAccount("claude-code", { CLAUDE_CODE_USE_BEDROCK: "1" }, { home: "/h", read })
        .type,
    ).toBe("bedrock");
    expect(
      detectAgentAccount("claude-code", {}, { home: "/h", read: files({}), platform: "linux" }),
    ).toEqual({ harness: "claude-code", type: "unknown" });
  });

  test("other harnesses are unknown", () => {
    expect(detectAgentAccount("gemini", {}).type).toBe("unknown");
  });
});

describe("automations-only mode", () => {
  const AUTOMATIONS_ONLY = `
[workspace]
mode = "automations_only"
ci_failure_fix = true
auto_merge = true

[defaults]
tracker = "jira"
task_query = "project = ABC"
worker_task_args = "--create-pr --auto-review"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"

[[automations]]
id = "nightly"
enabled = true
prompt = "Summarize"
cron = "0 3 * * *"
open_pr = false
`;

  test("turns off tracker polling and every PR capability despite GITHUB_TOKEN and a relay", () => {
    const plan = deriveWorkerPlan(
      input(AUTOMATIONS_ONLY, { relay: { usesHostedApp: true, routedSlugs: ["acme/api"] } }),
    );
    expect(plan.mode).toBe("automations_only");
    expect(plan.work.trackerSources).toEqual([]);
    expect(plan.work.taskArgs).toEqual([]);
    expect(plan.work.automations).toEqual({ total: 1, enabled: 1, openPr: 0 });
    const [repo] = plan.repos;
    expect(repo?.credential).toBe("GITHUB_TOKEN");
    expect(repo?.events).toBeUndefined();
    expect(repo?.missingCredential).toBeUndefined();
    for (const key of [
      "openPrs",
      "reviewFeedback",
      "mentions",
      "ciFixes",
      "conflictResolution",
      "autoMerge",
    ] as const) {
      expect(repo?.[key]).toEqual({ enabled: false, reason: "automations-only mode" });
    }
    expect(plan.disabledByMode).toContain("relay events");
    expect(plan.disabledByMode).toContain("base sync");
  });

  test("renders the mode and lists each disabled handler", () => {
    const lines = renderWorkerPlan(deriveWorkerPlan(input(AUTOMATIONS_ONLY)));
    const text = lines.join("\n");
    expect(text).toContain('Mode: automations-only ([workspace].mode = "automations_only")');
    expect(text).toContain(
      "Runs: 1 automation enabled (0 with open_pr = true), ad-hoc tasks from `devintern worker add`; tasks run with no extra flags",
    );
    for (const handler of [
      "tracker polling",
      "Sentry monitors",
      "estimations",
      "relay events",
      "PR creation",
      "PR review feedback",
      "@mentions",
      "CI fixes",
      "conflict resolution",
      "base sync",
      "auto-merge",
      "stacked PR maintenance",
    ]) {
      expect(lines).toContain(`     – ${handler}: off (automations-only mode)`);
    }
    expect(text).toContain(
      'Repo "api" (GitHub acme/api; GITHUB_TOKEN set): no PRs (automations-only mode)',
    );
    expect(text).not.toContain("Tracker:");
    expect(text).not.toContain("✓");
  });

  test("full mode lists no mode-disabled handlers", () => {
    const plan = deriveWorkerPlan(input(BASE));
    expect(plan.mode).toBe("full");
    expect(plan.disabledByMode).toEqual([]);
    expect(renderWorkerPlan(plan).join("\n")).not.toContain("Mode:");
  });
});
