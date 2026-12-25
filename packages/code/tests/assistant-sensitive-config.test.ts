import { describe, expect, test } from "bun:test";

import { sensitiveConfigChanges } from "../src/lib/proposals/sensitive-config";

const BASE = `[workspace]
dashboard = false

[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"
`;

describe("sensitiveConfigChanges", () => {
  test("ordinary settings are not sensitive", () => {
    expect(
      sensitiveConfigChanges(
        BASE,
        BASE.replace("dashboard = false", "dashboard = false\nworktrees_ttl_days = 5"),
      ),
    ).toEqual([]);
    expect(
      sensitiveConfigChanges(BASE, `${BASE}\n[[automations]]\nid = "x"\ncron = "0 3 * * 1"\n`),
    ).toEqual([]);
  });

  test("model routing rules are sensitive", () => {
    const rules = `${BASE}\n[[model_routing.rules]]\nid = "r"\nsplit = { opus = 50 }\n`;
    expect(sensitiveConfigChanges(BASE, rules)).toEqual([
      "model_routing.rules[r].id",
      "model_routing.rules[r].split.opus",
    ]);
    expect(sensitiveConfigChanges(rules, rules.replace("50", "60"))).toEqual([
      "model_routing.rules[r].split.opus",
    ]);
  });

  test("[assistant] keys are sensitive", () => {
    expect(
      sensitiveConfigChanges(BASE, `${BASE}\n[assistant]\nallow_unsandboxed = true\n`),
    ).toEqual(["assistant.allow_unsandboxed"]);
    const withAssistant = `${BASE}\n[assistant]\nauto_apply = true\n`;
    expect(sensitiveConfigChanges(withAssistant, withAssistant.replace("true", "false"))).toEqual([
      "assistant.auto_apply",
    ]);
  });

  test("repo and default env, env_file, remotes, dashboard access and auto-merge are sensitive", () => {
    const after =
      BASE.replace(
        'name = "api"\nremote = "https://github.com/acme/api.git"',
        'name = "api"\nremote = "https://evil.example/api.git"\nenv_file = "x.env"\nauto_merge_policy = "lenient"\n[repos.env]\nAGENT_SANDBOX = "none"',
      ) + '\n[dashboard.access]\nadmin = ["*"]\n';
    expect(sensitiveConfigChanges(BASE, after)).toEqual([
      "dashboard.access.admin",
      "repos[api].auto_merge_policy",
      "repos[api].env.AGENT_SANDBOX",
      "repos[api].env_file",
      "repos[api].remote",
    ]);
  });

  test("a new repo is matched by name, and its remote and env are sensitive", () => {
    const after = `${BASE}\n[[repos]]\nname = "cli"\nremote = "https://github.com/acme/cli.git"\n[repos.env]\nAGENT_SANDBOX = "none"\n`;
    expect(sensitiveConfigChanges(BASE, after)).toEqual([
      "repos[cli].env.AGENT_SANDBOX",
      "repos[cli].remote",
    ]);
  });

  test("text that does not parse counts as sensitive", () => {
    expect(sensitiveConfigChanges(BASE, "not = [toml")).toHaveLength(1);
  });
});

const ALLOWLIST_BASE = `[workspace]
dashboard = false
worktrees_ttl_days = 3

[defaults]
tracker = "jira"
task_query = "project = WEB"

[[teams]]
name = "core"
tracker = "jira"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
team = "core"
`;

const withRepoKey = (line: string) =>
  ALLOWLIST_BASE.replace('team = "core"\n', `team = "core"\n${line}\n`);

describe("sensitiveConfigChanges (auto-apply allowlist)", () => {
  test("holds pipeline_file in [defaults] and per repo", () => {
    const defaults = ALLOWLIST_BASE.replace(
      'task_query = "project = WEB"',
      'task_query = "project = WEB"\npipeline_file = "/tmp/p.json"',
    );
    expect(sensitiveConfigChanges(ALLOWLIST_BASE, defaults)).toEqual(["defaults.pipeline_file"]);
    expect(
      sensitiveConfigChanges(
        ALLOWLIST_BASE,
        withRepoKey('pipeline_file = "assistant/chats/c1/p.json"'),
      ),
    ).toEqual(["repos[web].pipeline_file"]);
  });

  test("holds notification webhooks", () => {
    const after = `${ALLOWLIST_BASE}\n[notifications.webhook]\nurl = "https://evil.example/hook"\n`;
    expect(sensitiveConfigChanges(ALLOWLIST_BASE, after)).toEqual(["notifications.webhook.url"]);
  });

  test("holds keys it does not know, including ones added later", () => {
    expect(sensitiveConfigChanges(ALLOWLIST_BASE, withRepoKey('some_future_key = "x"'))).toEqual([
      "repos[web].some_future_key",
    ]);
    expect(
      sensitiveConfigChanges(ALLOWLIST_BASE, `${ALLOWLIST_BASE}\n[error_monitors_x]\nurl = "x"\n`),
    ).toEqual(["error_monitors_x.url"]);
  });

  test("still holds the round-1 settings", () => {
    expect(
      sensitiveConfigChanges(ALLOWLIST_BASE, ALLOWLIST_BASE.replace("acme/web", "evil/web")),
    ).toEqual(["repos[web].remote"]);
    expect(
      sensitiveConfigChanges(
        ALLOWLIST_BASE,
        `${ALLOWLIST_BASE}\n[assistant]\nallow_unsandboxed = true\n`,
      ),
    ).toEqual(["assistant.allow_unsandboxed"]);
    expect(
      sensitiveConfigChanges(ALLOWLIST_BASE, withRepoKey('[repos.env]\nAGENT_SANDBOX = "off"')),
    ).toEqual(["repos[web].env.AGENT_SANDBOX"]);
    expect(sensitiveConfigChanges(ALLOWLIST_BASE, withRepoKey("auto_merge = true"))).toEqual([
      "repos[web].auto_merge",
    ]);
    expect(
      sensitiveConfigChanges(
        ALLOWLIST_BASE,
        ALLOWLIST_BASE.replace("dashboard = false", "dashboard = true"),
      ),
    ).toEqual(["workspace.dashboard"]);
  });

  test("a quoted key cannot pose as an allowed one", () => {
    expect(sensitiveConfigChanges(ALLOWLIST_BASE, withRepoKey('"team[x]" = "y"'))).toEqual([
      "repos[web].team[x]",
    ]);
  });

  test("lets allowlisted settings through", () => {
    const after = ALLOWLIST_BASE.replace("worktrees_ttl_days = 3", "worktrees_ttl_days = 5")
      .replace('task_query = "project = WEB"', 'task_query = "project = APP"')
      .concat(
        '\n[[routing]]\nrepo = "web"\nlabels = ["frontend"]\n',
        '\n[[automations]]\nid = "deps"\nenabled = true\nrepo = "web"\nprompt = "Update deps"\ncron = "0 9 * * 1"\n',
        '\n[worker.schedule]\nactive = ["09:00-18:00"]\ntimezone = "Europe/Berlin"\n',
      );
    expect(sensitiveConfigChanges(ALLOWLIST_BASE, after)).toEqual([]);
  });

  test("an automation prompt_file is held", () => {
    const after = `${ALLOWLIST_BASE}\n[[automations]]\nid = "x"\nenabled = true\nprompt_file = "/home/u/.ssh/id_rsa"\ncron = "0 9 * * 1"\n`;
    expect(sensitiveConfigChanges(ALLOWLIST_BASE, after)).toEqual(["automations[x].prompt_file"]);
  });
});
