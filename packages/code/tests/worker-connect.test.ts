import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  loadRelayState,
  saveRelayState,
  verifiedGitHubRelayRepositories,
} from "../src/lib/relay/connect";
import { createRelayAutoVerifier } from "../src/lib/relay/auto-verify";
import { parseConnectArgs, runWorkerConnectCommand } from "../src/lib/init/worker-connect";
import { loadWorkspaceConfig } from "../src/lib/workspace/config";

describe("runWorkerConnectCommand", () => {
  let workspaceDir: string;
  let logs: string[];
  let errors: string[];
  const originalLog = console.log;
  const originalError = console.error;
  const savedLinearKey = process.env.LINEAR_API_KEY;
  const savedSentryToken = process.env.SENTRY_AUTH_TOKEN;
  const savedWorkspaceDir = process.env.DEVINTERN_WORKSPACE_DIR;
  const savedGitLabAdminToken = process.env.GITLAB_WEBHOOK_ADMIN_TOKEN;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "devintern-worker-connect-"));
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[defaults]
tracker = "linear"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[[repos]]
name = "mirror"
remote = "https://git.example.com/acme/api.git"
[repos.env]
GITHUB_REPO = "acme/api"
`,
      "utf8",
    );
    writeFileSync(join(workspaceDir, ".env"), "LINEAR_API_KEY=workspace-key\n", "utf8");
    process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
    delete process.env.SENTRY_AUTH_TOKEN;
    logs = [];
    errors = [];
    console.log = (...values: unknown[]) => logs.push(values.join(" "));
    console.error = (...values: unknown[]) => errors.push(values.join(" "));
  });

  afterEach(() => {
    console.log = originalLog;
    console.error = originalError;
    if (savedLinearKey === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = savedLinearKey;
    if (savedSentryToken === undefined) delete process.env.SENTRY_AUTH_TOKEN;
    else process.env.SENTRY_AUTH_TOKEN = savedSentryToken;
    if (savedWorkspaceDir === undefined) delete process.env.DEVINTERN_WORKSPACE_DIR;
    else process.env.DEVINTERN_WORKSPACE_DIR = savedWorkspaceDir;
    if (savedGitLabAdminToken === undefined) delete process.env.GITLAB_WEBHOOK_ADMIN_TOKEN;
    else process.env.GITLAB_WEBHOOK_ADMIN_TOKEN = savedGitLabAdminToken;
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("pairs every unverified workspace repo and continues after a failure", async () => {
    saveRelayState(
      {
        relayUrl: "https://relay.test",
        customerId: "customer-1",
        connectedAt: "2026-09-02T00:00:00.000Z",
        registrations: [],
        relayToken: "drt_test",
        githubRepositories: [{ repo: "acme/api", installationId: 10, repositoryId: 20 }],
      },
      workspaceDir,
    );
    const calls: Array<{ target: string; repos?: string[] }> = [];

    const result = await runWorkerConnectCommand([], {
      workspaceDir,
      runConnect: async (target, deps) => {
        calls.push({ target, repos: deps?.repos });
        return deps?.repos?.includes("acme/web") ? 1 : 0;
      },
    });

    expect(result).toBe(1);
    expect(calls).toEqual([{ target: "github", repos: ["acme/web"] }]);
    expect(logs.join("\n")).toContain("acme/api is already verified");
    expect(errors.join("\n")).toContain("1 workspace repository pairing(s) failed");
  });

  test("pairs repositories from the same owner in one installation", async () => {
    const calls: Array<{ target: string; repos?: string[] }> = [];

    const result = await runWorkerConnectCommand([], {
      workspaceDir,
      runConnect: async (target, deps) => {
        calls.push({ target, repos: deps.repos });
        saveRelayState(
          {
            relayUrl: "https://relay.test",
            customerId: "customer-1",
            connectedAt: new Date().toISOString(),
            registrations: [],
            relayToken: "drt_test",
            githubRepositories: [
              { repo: "acme/api", installationId: 10, repositoryId: 20 },
              { repo: "acme/web", installationId: 10, repositoryId: 21 },
            ],
          },
          workspaceDir,
        );
        return 0;
      },
    });

    expect(result).toBe(0);
    expect(calls).toEqual([{ target: "github", repos: ["acme/api", "acme/web"] }]);
  });

  test("bare connect configures both GitHub and GitLab code hosts", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[defaults]
tracker = "linear"

[[repos]]
name = "github-api"
remote = "git@github.com:acme/api.git"

[[repos]]
name = "gitlab-api"
remote = "git@gitlab.com:acme/platform.git"
[repos.env]
GITLAB_WEBHOOK_ADMIN_TOKEN = "admin"
`,
    );
    const calls: Array<{ target: string; repos?: string[]; projectPath?: string }> = [];

    const result = await runWorkerConnectCommand([], {
      workspaceDir,
      runConnect: async (target, deps) => {
        calls.push({
          target,
          repos: deps.repos,
          projectPath: deps.gitlabProject?.projectPath,
        });
        return 0;
      },
    });

    expect(result).toBe(0);
    expect(calls).toEqual([
      { target: "github", repos: ["acme/api"], projectPath: undefined },
      { target: "gitlab", repos: undefined, projectPath: "acme/platform" },
    ]);
  });

  test("rejects repository selection for relay targets", async () => {
    const result = await runWorkerConnectCommand(["github", "--repo", "acme/web"], {
      workspaceDir,
    });

    expect(result).toBe(1);
    expect(errors.join("\n")).toContain("--repo is only valid for Sentry and Datadog connect");
  });

  test("connect gitlab discovers cloud and self-managed projects and continues after failure", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[defaults]
tracker = "linear"

[[repos]]
name = "cloud"
remote = "git@gitlab.com:acme/cloud.git"
[repos.env]
GITLAB_WEBHOOK_ADMIN_TOKEN = "cloud-admin"

[[repos]]
name = "self-managed"
remote = "git@git.internal:platform/service.git"
[repos.env]
GITLAB_CODE_HOST_URL = "https://gitlab.internal"
GITLAB_CODE_HOST_ALIASES = "git.internal"
GITLAB_WEBHOOK_ADMIN_TOKEN = "self-admin"

[[repos]]
name = "duplicate"
remote = "https://gitlab.com/acme/cloud.git"
`,
    );
    const calls: Array<{
      target: string;
      project?: { instanceUrl: string; projectPath: string };
      token?: string;
    }> = [];

    const result = await runWorkerConnectCommand(["gitlab"], {
      workspaceDir,
      runConnect: async (target, deps) => {
        calls.push({
          target,
          project: deps.gitlabProject,
          token: deps.env?.GITLAB_WEBHOOK_ADMIN_TOKEN,
        });
        return deps.gitlabProject?.instanceUrl === "https://gitlab.internal" ? 1 : 0;
      },
    });

    expect(result).toBe(1);
    expect(calls).toEqual([
      {
        target: "gitlab",
        project: { instanceUrl: "https://gitlab.com", projectPath: "acme/cloud" },
        token: "cloud-admin",
      },
      {
        target: "gitlab",
        project: {
          instanceUrl: "https://gitlab.internal",
          projectPath: "platform/service",
        },
        token: "self-admin",
      },
    ]);
    expect(errors.join("\n")).toContain("1 GitLab project hook setup(s) failed");
  });

  test("GitLab disconnect is explicit and applies to every configured project", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[defaults]
tracker = "linear"

[[repos]]
name = "gitlab"
remote = "git@gitlab.com:acme/platform.git"
`,
    );
    const disconnectFlags: Array<boolean | undefined> = [];

    const result = await runWorkerConnectCommand(["gitlab", "--disconnect"], {
      workspaceDir,
      runConnect: async (_target, deps) => {
        disconnectFlags.push(deps.disconnectGitLab);
        return 0;
      },
    });

    expect(result).toBe(0);
    expect(disconnectFlags).toEqual([true]);
  });

  test("rejects unknown connect targets before touching the workspace", async () => {
    const result = await runWorkerConnectCommand(["bogus"], { workspaceDir });

    expect(result).toBe(1);
    expect(errors.join("\n")).toContain("Unsupported connect target 'bogus'");
  });

  test("honors a caller-supplied parse so attribution and execution share one result", async () => {
    // The CLI entry parses once and passes the result through deps; if the
    // command re-parsed the args it would reject target 'bogus' instead of
    // running the status flow the shared parse selected.
    const result = await runWorkerConnectCommand(["bogus"], {
      workspaceDir,
      parsed: parseConnectArgs(["status"]),
      runConnect: async (target) => {
        expect(target).toBe("status");
        return 0;
      },
    });

    expect(result).toBe(0);
  });

  test("connect sentry validates and adds a monitor for the selected repo", async () => {
    const answers = ["", "acme", "frontend", "environment:production", "sntrys_connect"];
    const result = await runWorkerConnectCommand(["sentry", "--token", "--repo", "web"], {
      workspaceDir,
      prompt: async () => answers.shift() ?? "",
      validateSentry: async (options) => {
        expect(options).toEqual({
          authToken: "sntrys_connect",
          organization: "acme",
          project: "frontend",
          baseUrl: "https://sentry.io",
          query: "environment:production",
        });
        return 2;
      },
    });

    expect(result).toBe(0);
    const configText = readFileSync(join(workspaceDir, "workspace.toml"), "utf8");
    expect(configText).toContain('id = "sentry-frontend"');
    expect(configText).toContain('repo = "web"');
    const envPath = join(workspaceDir, "env", "sentry-frontend.env");
    expect(readFileSync(envPath, "utf8")).toBe("SENTRY_AUTH_TOKEN=sntrys_connect\n");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(logs.join("\n")).toContain("2 unresolved issue(s)");
  });

  test("connect sentry rejects an unknown repository before prompting", async () => {
    let prompted = false;
    const result = await runWorkerConnectCommand(["sentry", "--repo", "missing"], {
      workspaceDir,
      prompt: async () => {
        prompted = true;
        return "";
      },
    });

    expect(result).toBe(1);
    expect(prompted).toBe(false);
    expect(logs.join("\n")).toContain('workspace repository "missing" does not exist');
  });

  test("connect sentry prompts for the repo when a multi-repo checkout cannot be inferred", async () => {
    const answers = ["api", "", "acme", "backend", "", "sntrys_backend"];
    const result = await runWorkerConnectCommand(["sentry", "--token"], {
      workspaceDir,
      cwd: workspaceDir,
      prompt: async () => answers.shift() ?? "",
      validateSentry: async () => 0,
    });

    expect(result).toBe(0);
    expect(logs.join("\n")).toContain("Workspace repositories: api, web, mirror");
    expect(readFileSync(join(workspaceDir, "workspace.toml"), "utf8")).toContain('repo = "api"');
  });

  test("connect sentry refuses a non-interactive session instead of waiting for input", async () => {
    const result = await runWorkerConnectCommand(["sentry", "--repo", "web"], {
      workspaceDir,
    });

    expect(result).toBe(1);
    expect(errors.join("\n")).toContain("worker connect sentry' is interactive");
  });

  test("status reports workspace repos without verified pairing", async () => {
    saveRelayState(
      {
        relayUrl: "https://relay.test",
        customerId: "customer-1",
        connectedAt: "2026-09-02T00:00:00.000Z",
        registrations: [],
        relayToken: "drt_test",
        githubRepositories: [{ repo: "acme/api", installationId: 10, repositoryId: 20 }],
      },
      workspaceDir,
    );

    const result = await runWorkerConnectCommand(["status"], {
      workspaceDir,
      runConnect: async (target) => {
        expect(target).toBe("status");
        return 0;
      },
    });

    expect(result).toBe(0);
    expect(logs.join("\n")).toContain("Unverified workspace repositories: acme/web");
    expect(logs.join("\n")).toContain('"All repositories" access verify automatically');
  });

  test("status reports GitLab verification independently from GitHub", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[defaults]
tracker = "linear"

[[repos]]
name = "gitlab"
remote = "git@gitlab.com:acme/platform.git"
`,
    );
    saveRelayState(
      {
        relayUrl: "https://relay.test",
        customerId: "customer-1",
        connectedAt: "2026-09-02T00:00:00.000Z",
        registrations: [],
        relayToken: "drt_test",
      },
      workspaceDir,
    );

    const result = await runWorkerConnectCommand(["status"], {
      workspaceDir,
      runConnect: async () => 0,
    });

    expect(result).toBe(0);
    expect(logs.join("\n")).toContain(
      "GitLab projects without local relay registration: acme/platform",
    );
    expect(logs.join("\n")).toContain("devintern worker connect gitlab");
  });

  test("tracker connect loads workspace env without overriding the shell", async () => {
    process.env.LINEAR_API_KEY = "shell-key";
    let observedKey: string | undefined;

    const result = await runWorkerConnectCommand(["linear"], {
      workspaceDir,
      runConnect: async (target) => {
        expect(target).toBe("linear");
        observedKey = process.env.LINEAR_API_KEY;
        return 0;
      },
    });

    expect(result).toBe(0);
    expect(observedKey).toBe("shell-key");
  });

  test("tracker connect loads the selected team's credential layers", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[[teams]]
name = "growth"
tracker = "linear"
task_query = "{}"
repo = "web"
env_file = "growth.env"
  [teams.env]
  TEAM_MARKER = "inline"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`,
    );
    writeFileSync(join(workspaceDir, "growth.env"), "LINEAR_API_KEY=team-key\n", "utf8");
    let observed: Record<string, string | undefined> | undefined;

    const result = await runWorkerConnectCommand(["linear", "--team", "growth"], {
      workspaceDir,
      runConnect: async (_target, deps) => {
        observed = deps.env;
        return 0;
      },
    });

    expect(result).toBe(0);
    expect(observed?.LINEAR_API_KEY).toBe("team-key");
    expect(observed?.TEAM_MARKER).toBe("inline");
    expect(logs.join("\n")).toContain("team 'growth'");
  });

  test("same-tracker teams connect separately with explicit team identity", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[[teams]]
name = "platform"
tracker = "linear"
task_query = "{}"
repo = "api"

[[teams]]
name = "growth"
tracker = "linear"
task_query = "{}"
repo = "web"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`,
    );
    let observedTeam: string | undefined;
    const result = await runWorkerConnectCommand(["linear", "--team", "growth"], {
      workspaceDir,
      runConnect: async (_target, deps) => {
        observedTeam = deps.team;
        return 0;
      },
    });

    expect(result).toBe(0);
    expect(observedTeam).toBe("growth");
  });

  test("same-tracker connect requires an explicit team", async () => {
    writeFileSync(
      join(workspaceDir, "workspace.toml"),
      `[[teams]]
name = "platform"
tracker = "jira"
task_query = "project = PLAT"
repo = "api"

[[teams]]
name = "growth"
tracker = "jira"
task_query = "project = GROW"
repo = "web"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
`,
    );
    const result = await runWorkerConnectCommand(["jira"], { workspaceDir });
    expect(result).toBe(1);
    expect(errors.join("\n")).toContain("Select one with --team <name>");
  });

  test("requires a workspace instead of writing repository-local relay state", async () => {
    rmSync(join(workspaceDir, "workspace.toml"));

    const result = await runWorkerConnectCommand([], {
      workspaceDir,
    });

    expect(result).toBe(1);
    expect(errors.join("\n")).toContain("No workspace found");
    expect(errors.join("\n")).toContain("devintern worker init");
  });

  describe("worker relay auto-verify", () => {
    function seedState(): void {
      saveRelayState(
        {
          relayUrl: "https://relay.test",
          customerId: "customer-1",
          connectedAt: "2026-09-02T00:00:00.000Z",
          registrations: [],
          relayToken: "drt_worker",
          githubRepositories: [{ repo: "acme/api", installationId: 10, repositoryId: 20 }],
        },
        workspaceDir,
      );
    }

    function verifier(fetchImpl: typeof fetch, warnings: string[] = []) {
      return createRelayAutoVerifier({
        config: loadWorkspaceConfig(join(workspaceDir, "workspace.toml")),
        workspaceDir,
        relayUrl: "https://relay.test",
        relayToken: "drt_worker",
        fetchImpl,
        log: (line) => logs.push(line),
        warn: (line) => warnings.push(line),
      });
    }

    test("merges verified repositories into relay state and logs one line", async () => {
      seedState();
      const requests: Array<{ url: string; auth?: string; body: unknown }> = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(input),
          auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
          body: JSON.parse(String(init?.body)),
        });
        return new Response(
          JSON.stringify({
            customerId: "customer-1",
            licenseSource: "solo-automation",
            registrations: [],
            repositories: [{ repo: "acme/web", installationId: 10, repositoryId: 21 }],
            unverified: [],
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      const verify = verifier(fetchImpl);
      await verify();
      // Nothing left to verify: a reload does not contact the relay again.
      await verify();

      expect(requests).toEqual([
        {
          url: "https://relay.test/v1/github/verify",
          auth: "Bearer drt_worker",
          body: { repos: ["acme/web"] },
        },
      ]);
      const state = loadRelayState(workspaceDir);
      expect(state?.relayToken).toBe("drt_worker");
      expect(
        verifiedGitHubRelayRepositories(state)
          .map((repository) => repository.repo)
          .sort(),
      ).toEqual(["acme/api", "acme/web"]);
      expect(logs.filter((line) => line.includes("[relay]"))).toEqual([
        "🔐 [relay] GitHub repositories: verified acme/web",
      ]);
    });

    test("retries an unchanged set on every reload but logs an unchanged result once", async () => {
      seedState();
      let requests = 0;
      let appHasAccess = false;
      const fetchImpl = (async () => {
        requests++;
        return new Response(
          JSON.stringify({
            customerId: "customer-1",
            licenseSource: "solo-automation",
            registrations: [],
            repositories: appHasAccess
              ? [{ repo: "acme/web", installationId: 10, repositoryId: 21 }]
              : [],
            unverified: appHasAccess ? [] : [{ repo: "acme/web", reason: "not_installed" }],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const verify = verifier(fetchImpl);
      await verify();
      await verify();
      expect(requests).toBe(2);

      // The user grants the App access on GitHub; the next reload verifies it.
      appHasAccess = true;
      await verify();
      expect(requests).toBe(3);
      await verify();
      expect(requests).toBe(3);

      expect(logs.filter((line) => line.includes("[relay]"))).toEqual([
        "🔐 [relay] GitHub repositories: still unverified acme/web " +
          "(run `devintern worker connect github`)",
        "🔐 [relay] GitHub repositories: verified acme/web",
      ]);
    });

    test("tolerates network errors and older relays without throwing", async () => {
      seedState();
      const warnings: string[] = [];
      const failing = verifier(
        (async () => {
          throw new Error("connection refused");
        }) as unknown as typeof fetch,
        warnings,
      );
      await failing();
      expect(warnings).toEqual([
        "⚠️  [relay] GitHub repository auto-verification failed: connection refused",
      ]);

      const legacy = verifier(
        (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
        warnings,
      );
      await legacy();
      expect(warnings).toHaveLength(1);
      expect(logs.filter((line) => line.includes("[relay]"))).toEqual([]);
      expect(
        verifiedGitHubRelayRepositories(loadRelayState(workspaceDir)).map(
          (repository) => repository.repo,
        ),
      ).toEqual(["acme/api"]);
    });
  });
});
