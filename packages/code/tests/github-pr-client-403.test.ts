import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "crypto";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  githubTokenGrantHint,
  injectedGitHubTokenEnv,
  saveGitHubOAuthCredential,
} from "@devintern/task-trackers";

import { PRManager } from "../src/lib/code-host";

const APP_KEYS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GITHUB_APP_PRIVATE_KEY_BASE64",
] as const;
const realFetch = globalThis.fetch;
const savedEnv = Object.fromEntries(APP_KEYS.map((key) => [key, process.env[key]]));
let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "devintern-pr-403-"));
  for (const key of APP_KEYS) delete process.env[key];
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const key of APP_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(workspaceDir, { recursive: true, force: true });
});

/** Environment of each credential type; every one is refused by the same stubbed GitHub. */
const credentials = {
  token: () => ({ GITHUB_TOKEN: "ghp_mine" }),
  signIn: async () => {
    await saveGitHubOAuthCredential(
      { version: 1, accessToken: "ghu_signin", clientId: "Iv1.test", login: "octocat", userId: 1 },
      { workspaceDir },
    );
    return {};
  },
  // A nested run that got the sign-in token but cannot reach its store.
  injectedSignIn: () => injectedGitHubTokenEnv("ghu_injected"),
  installation: () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    process.env.GITHUB_APP_ID = "1";
    process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = Buffer.from(pem).toString("base64");
    return {};
  },
};

const bearers: Record<keyof typeof credentials, string> = {
  token: "ghp_mine",
  signIn: "ghu_signin",
  injectedSignIn: "ghu_injected",
  installation: "ghs_installation",
};

/** Create a PR with `kind`, answered by `status` and `message`. */
async function create(kind: keyof typeof credentials, status: number, message: string) {
  const env = { DEVINTERN_WORKSPACE_DIR: workspaceDir, ...(await credentials[kind]()) };
  const createdWith: Array<string | null> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/installation")) return Response.json({ id: 5 });
    if (url.endsWith("/access_tokens")) {
      return Response.json({
        token: "ghs_installation",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    createdWith.push(new Headers(init.headers).get("Authorization"));
    return Response.json({ message }, { status });
  }) as unknown as typeof fetch;
  const manager = new PRManager(env);
  manager.detectRepository = async () => ({
    platform: "github",
    provider: "github",
    repository: "acme/app",
    projectPath: "acme/app",
    instanceUrl: "https://github.com",
  });
  const result = await manager.createPullRequest(
    { key: "DEV-1", summary: "Test" } as never,
    "feature/x",
  );
  expect(createdWith).toEqual([`Bearer ${bearers[kind]}`]);
  return result;
}

const DENIED = "Resource not accessible by integration";
const INSTALLATIONS =
  "acme must approve the permissions at https://github.com/settings/installations " +
  "(for an organization, an organization owner approves them in its settings)";
const signInMessage =
  `GitHub PR creation failed: ${DENIED}. The App needs Pull requests: Read and write. ` +
  "The DevIntern AI App installation for acme has not approved the App's current permissions, " +
  `or your GitHub user lacks access to acme/app. ${INSTALLATIONS}`;

describe("403 credential denial on PR creation", () => {
  test.each([
    [
      "token",
      `GitHub PR creation failed: ${DENIED}. ${githubTokenGrantHint("acme/app")} (Pull requests: Read and write)`,
    ],
    ["signIn", signInMessage],
    ["injectedSignIn", signInMessage],
    [
      "installation",
      `GitHub PR creation failed: ${DENIED}. The App needs Pull requests: Read and write. ` +
        "The GitHub App installation for acme has not approved the App's current permissions, " +
        `or does not include acme/app. ${INSTALLATIONS}`,
    ],
  ] as const)("%s: permanent, with the fix for that credential", async (kind, message) => {
    expect(await create(kind, 403, DENIED)).toEqual({ success: false, permanent: true, message });
  });

  test.each(["token", "signIn", "installation"] as const)(
    "%s: a rate limit and a 401 stay retryable",
    async (kind) => {
      expect(await create(kind, 403, "API rate limit exceeded")).toEqual({
        success: false,
        message: "GitHub PR creation failed: API rate limit exceeded",
      });
      expect((await create(kind, 401, "Bad credentials")).permanent).toBeUndefined();
    },
  );
});
