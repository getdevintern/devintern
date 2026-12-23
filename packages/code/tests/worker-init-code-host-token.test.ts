/** The worker wizard's pull-request token step, by the checkout's `origin` host. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";

import { resolveGitLabCodeHostConfig } from "../src/lib/code-host/shared";
import { githubTokenStep } from "../src/lib/init/worker-init-github-token";
import type { PromptRun } from "../src/lib/init/worker-init-run";
import { gitCredentialSources } from "../src/lib/utils/git-credentials";
import { parseEnvContent } from "@devintern/task-trackers";

const ENV_KEYS = [
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "GITLAB_BASE_URL",
  "GITLAB_CODE_HOST_TOKEN",
  "GITLAB_CODE_HOST_URL",
  "GITLAB_CODE_HOST_ALIASES",
  "DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST",
];

describe("pull-request token step by origin host", () => {
  const saved: Record<string, string | undefined> = {};
  let tempDir: string;
  let checkout: string;
  let envPath: string;
  let logs: string[];
  let questions: string[];

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = mkdtempSync(path.join(tmpdir(), "devintern-code-host-token-"));
    checkout = path.join(tempDir, "checkout");
    mkdirSync(checkout);
    execFileSync("git", ["init", "--quiet"], { cwd: checkout });
    envPath = path.join(tempDir, ".env");
    logs = [];
    questions = [];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function runStep(origin: string | null, answer = "", trackerType = "markdown") {
    if (origin) execFileSync("git", ["remote", "add", "origin", origin], { cwd: checkout });
    const ask = async (question: string) => {
      questions.push(question);
      return answer;
    };
    await githubTokenStep({
      input: "prompts",
      workspaceDir: tempDir,
      cwd: checkout,
      trackerType,
      prompt: ask,
      promptSecret: ask,
      log: (message: string) => logs.push(message),
      deps: { githubCliToken: () => null },
    } as unknown as PromptRun);
  }

  /** The saved `.env` alone must authorize merge requests and git pushes. */
  function expectUsableForMergeRequests(url: string, trackerType: string, tokenVar: string) {
    const env = {
      ...parseEnvContent(savedEnv()),
      TASK_TRACKER: trackerType,
      DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST: "true",
    };
    expect(resolveGitLabCodeHostConfig(url, env).ok).toBe(true);
    expect(gitCredentialSources(env)).toContainEqual({ url, username: "oauth2", tokenVar });
  }

  const output = () => logs.join("\n");
  const savedEnv = () => (existsSync(envPath) ? readFileSync(envPath, "utf8") : "");

  test.each(["git@github.com:acme/app.git", "ssh://git@ssh.github.com:443/acme/app.git", null])(
    "asks for the GitHub token with origin %s",
    async (origin) => {
      await runStep(origin);
      expect(output()).toContain(
        origin
          ? "DevIntern needs GitHub access to open pull requests. You can set it up later."
          : "DevIntern opens pull requests on GitHub",
      );
      if (origin) expect(output()).not.toContain("Bitbucket");
      expect(questions).toEqual([
        expect.stringContaining("GitHub token for creating pull requests"),
      ]);
    },
  );

  test("asks a GitLab origin for a GitLab token and saves it owner-only", async () => {
    await runStep("https://gitlab.com/example-group/demo.git", "glpat-pasted");
    expect(questions).toEqual([
      "GitLab token for creating merge requests (input hidden; optional, Enter to skip): ",
    ]);
    expect(output()).not.toContain("GitHub");
    expect(output()).toContain(
      "https://gitlab.com/-/user_settings/personal_access_tokens?name=DevIntern&scopes=api",
    );
    expect(savedEnv()).toContain("GITLAB_CODE_HOST_TOKEN=glpat-pasted");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(output()).toContain("also need DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST=true in");
    expectUsableForMergeRequests("https://gitlab.com", "markdown", "GITLAB_CODE_HOST_TOKEN");
    expect(output()).not.toContain("glpat-pasted");
  });

  test("skips the GitLab token on Enter", async () => {
    await runStep("git@gitlab.com:example-group/demo.git");
    expect(questions).toHaveLength(1);
    expect(savedEnv()).toBe("");
  });

  test("saves the GitLab tracker's token as GITLAB_TOKEN on the same instance", async () => {
    await runStep("https://gitlab.com/example-group/demo.git", "glpat-pasted", "gitlab");
    expect(savedEnv()).toContain("GITLAB_TOKEN=glpat-pasted");
    expect(savedEnv()).not.toContain("GITLAB_CODE_HOST_TOKEN");
    expectUsableForMergeRequests("https://gitlab.com", "gitlab", "GITLAB_TOKEN");
  });

  test("asks for a code-host token when the GitLab tracker is another instance", async () => {
    writeFileSync(
      envPath,
      "GITLAB_BASE_URL=https://git.acme.example\nGITLAB_TOKEN=glpat-tracker\n",
    );
    await runStep("https://gitlab.com/example-group/demo.git", "glpat-code", "gitlab");
    expect(questions).toHaveLength(1);
    expect(savedEnv()).toContain("GITLAB_TOKEN=glpat-tracker");
    expect(savedEnv()).toContain("GITLAB_CODE_HOST_TOKEN=glpat-code");
    expectUsableForMergeRequests("https://gitlab.com", "gitlab", "GITLAB_CODE_HOST_TOKEN");
  });

  test.each([
    ["GITLAB_CODE_HOST_TOKEN", "markdown"],
    ["GITLAB_CODE_HOST_TOKEN", "gitlab"],
    ["GITLAB_TOKEN", "gitlab"],
  ])("saves a shell %s without asking (%s tracker)", async (key, tracker) => {
    process.env[key] = "glpat-shell";
    await runStep("https://gitlab.com/example-group/demo.git", "", tracker);
    expect(questions).toEqual([]);
    expect(savedEnv()).toContain(`${key}=glpat-shell`);
  });

  test("does not reuse a shell GITLAB_TOKEN for another tracker", async () => {
    process.env.GITLAB_TOKEN = "glpat-shell";
    await runStep("https://gitlab.com/example-group/demo.git");
    expect(questions).toHaveLength(1);
    expect(savedEnv()).toBe("");
  });

  test.each([
    ["GITLAB_TOKEN", "gitlab"],
    ["GITLAB_CODE_HOST_TOKEN", "gitlab"],
    ["GITLAB_CODE_HOST_TOKEN", "markdown"],
  ])("keeps a saved %s (%s tracker), even with a GITHUB_TOKEN beside it", async (key, tracker) => {
    writeFileSync(envPath, `GITHUB_TOKEN=ghp_saved\n${key}=glpat-saved\n`);
    process.env.DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true";
    await runStep("https://gitlab.com/example-group/demo.git", "", tracker);
    expect(questions).toEqual([]);
    expect(output()).toBe("");
  });

  test("recognizes a self-managed GitLab the code-host layer is configured for", async () => {
    writeFileSync(envPath, "GITLAB_CODE_HOST_URL=https://git.acme.example\n");
    await runStep("git@git.acme.example:team/app.git");
    expect(questions).toEqual([expect.stringContaining("GitLab token")]);
    expect(output()).toContain("https://git.acme.example/-/user_settings/personal_access_tokens");
  });

  test("names BITBUCKET_TOKEN for a Bitbucket origin without asking", async () => {
    await runStep("git@bitbucket.org:acme/app.git");
    expect(questions).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(output()).toContain("BITBUCKET_TOKEN");
    expect(output()).toContain("https://devintern.com/docs/code/configuration#bitbucket");
    expect(output()).not.toContain("GitHub");
  });

  test("says the branch is only pushed for another host", async () => {
    await runStep("https://git.example.com/acme/app.git");
    expect(questions).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(output()).toContain("can't be opened for git.example.com; the branch is pushed only");
    expect(output()).not.toContain("GitHub");
  });

  test("still asks the GitHub tracker for its token on a GitLab origin", async () => {
    await runStep("https://gitlab.com/example-group/demo.git", "ghp_tracker", "github");
    expect(savedEnv()).toContain("GITHUB_TOKEN=ghp_tracker");
  });
});
