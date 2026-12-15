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

import { githubTokenStep } from "../src/lib/init/worker-init-github-token";
import type { PromptRun } from "../src/lib/init/worker-init-run";

const ENV_KEYS = [
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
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

  const output = () => logs.join("\n");
  const savedEnv = () => (existsSync(envPath) ? readFileSync(envPath, "utf8") : "");

  test.each(["git@github.com:acme/app.git", "ssh://git@ssh.github.com:443/acme/app.git", null])(
    "asks for the GitHub token with origin %s",
    async (origin) => {
      await runStep(origin);
      expect(output()).toContain("DevIntern opens pull requests on GitHub");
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
    expect(savedEnv()).toContain("GITLAB_TOKEN=glpat-pasted");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(output()).toContain(
      "DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST=true and GITLAB_CODE_HOST_TOKEN",
    );
    expect(output()).not.toContain("glpat-pasted");
  });

  test("skips the GitLab token on Enter", async () => {
    await runStep("git@gitlab.com:example-group/demo.git");
    expect(questions).toHaveLength(1);
    expect(savedEnv()).toBe("");
  });

  test("saves a shell GITLAB_TOKEN without asking", async () => {
    process.env.GITLAB_TOKEN = "glpat-shell";
    await runStep("https://gitlab.com/example-group/demo.git");
    expect(questions).toEqual([]);
    expect(savedEnv()).toContain("GITLAB_TOKEN=glpat-shell");
  });

  test("keeps a saved GITLAB_TOKEN, even with a GITHUB_TOKEN beside it", async () => {
    writeFileSync(envPath, "GITHUB_TOKEN=ghp_saved\nGITLAB_TOKEN=glpat-saved\n");
    process.env.DEVINTERN_EXPERIMENTAL_GITLAB_CODE_HOST = "true";
    await runStep("https://gitlab.com/example-group/demo.git", "", "gitlab");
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
