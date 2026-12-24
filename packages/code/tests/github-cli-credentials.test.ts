import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createGhDiffFetcher } from "../src/lib/plans/conformance";
import type { GhRunner } from "../src/lib/plans/conformance";

const PR = "https://github.com/acme/private/pull/3";

const WORKSPACE_TOML = `[defaults]
tracker = "markdown"

[[repos]]
name = "private"
remote = "git@github.com:acme/private.git"
env_file = "env/private.env"

[[repos]]
name = "inline"
remote = "git@github.com:acme/inline.git"
[repos.env]
GH_TOKEN = "inline-token"

[[repos]]
name = "teamed"
remote = "git@github.com:acme/teamed.git"
env_file = "env/private.env"

[[repos]]
name = "plain"
remote = "git@github.com:acme/plain.git"

[[teams]]
name = "platform"
repo = "teamed"
task_query = "todo"
env_file = "env/platform.env"
`;

let dir: string;
let saved: { GH_TOKEN?: string; GITHUB_TOKEN?: string };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gh-credentials-"));
  mkdirSync(join(dir, "env"));
  writeFileSync(join(dir, "workspace.toml"), WORKSPACE_TOML);
  writeFileSync(join(dir, ".env"), "GITHUB_TOKEN=workspace-token\n");
  writeFileSync(join(dir, "env/private.env"), "GITHUB_TOKEN=repo-token\n");
  writeFileSync(join(dir, "env/platform.env"), "GITHUB_TOKEN=team-token\n");
  saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  process.env.GH_TOKEN = "worker-gh-token";
  process.env.GITHUB_TOKEN = "workspace-token";
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** Fetch with a fake `gh` and return the environment it was given. */
async function envFor(repo: string, team?: string): Promise<Record<string, string | undefined>> {
  let seen: Record<string, string | undefined> = {};
  const run: GhRunner = async (args, env) => {
    expect(args).toEqual(["pr", "diff", PR]);
    seen = env;
    return { code: 0, stdout: "diff", stderr: "" };
  };
  expect(await createGhDiffFetcher(dir, run)({ prUrl: PR, repo, team })).toBe("diff");
  return seen;
}

async function failureFor(
  repo: string,
  stderr = "GraphQL: not found",
  team?: string,
): Promise<string> {
  const fetch = createGhDiffFetcher(dir, async () => ({ code: 1, stdout: "", stderr }));
  return fetch({ prUrl: PR, repo, team }).then(
    () => "",
    (error: Error) => error.message,
  );
}

describe("conformance diff credentials", () => {
  test("a repo's own token replaces the workspace one", async () => {
    const env = await envFor("private");
    expect(env.GITHUB_TOKEN).toBe("repo-token");
    // gh would prefer an inherited GH_TOKEN over the repo's token.
    expect(env.GH_TOKEN).toBeUndefined();
  });

  test("inline [repos.env] credentials win", async () => {
    expect((await envFor("inline")).GH_TOKEN).toBe("inline-token");
  });

  test("the repo's credential team wins over its env file, as for a run", async () => {
    expect((await envFor("teamed")).GITHUB_TOKEN).toBe("team-token");
  });

  test("the task's team is used for a repo it is not fixed to", async () => {
    expect((await envFor("private", "platform")).GITHUB_TOKEN).toBe("team-token");
  });

  test("a team's GITHUB_TOKEN wins over a repo's GH_TOKEN", async () => {
    const env = await envFor("inline", "platform");
    expect(env.GITHUB_TOKEN).toBe("team-token");
    expect(env.GH_TOKEN).toBeUndefined();
    expect(await failureFor("inline", "not found", "platform")).toContain(
      "GITHUB_TOKEN from team platform credentials",
    );
  });

  test.each(["plain", "unregistered"])("%s: the environment is unchanged", async (repo) => {
    expect(await envFor(repo)).toEqual({ ...process.env, GH_PAGER: "", NO_COLOR: "1" });
  });

  test("a failure names the credential source, never the token", async () => {
    const message = await failureFor("private", "bad credentials repo-token");
    expect(message).toBe(
      "bad credentials *** (tried GITHUB_TOKEN from repo private env_file; " +
        "check that this token can read the repository)",
    );
    expect(await failureFor("teamed")).toContain("GITHUB_TOKEN from team platform credentials");
    expect(await failureFor("plain")).toContain("tried the worker's GH_TOKEN");
  });

  test("without any token the failure points at the gh login", async () => {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    expect(await failureFor("plain")).toContain("tried the gh CLI login");
  });
});
