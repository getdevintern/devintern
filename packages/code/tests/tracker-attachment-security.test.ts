import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { AzureDevOpsClient, JiraClient, TrelloClient } from "@devintern/task-trackers";
import { AsanaTaskTrackerClient } from "../src/lib/trackers/asana/asana-task-tracker-client";
import { GitHubTaskTrackerClient } from "../src/lib/trackers/github/github-task-tracker-client";
import { GitLabTaskTrackerClient } from "../src/lib/trackers/gitlab/gitlab-task-tracker-client";
import { TrelloTaskTrackerClient } from "../src/lib/trackers/trello/trello-task-tracker-client";

const originalFetch = globalThis.fetch;
let root: string;
let outputDir: string;
let calls: Array<{ url: string; headers: Headers }>;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "tracker-attachments-"));
  outputDir = path.join(root, "a", "b");
  calls = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(root, { recursive: true, force: true });
});

function mockFetch(respond: (url: string) => Response = () => new Response("bytes")): void {
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers) });
    return respond(String(url));
  }) as typeof fetch;
}

describe("attachment downloads keep credentials on the tracker's host", () => {
  test("Asana sends no token to a download URL on another host", async () => {
    mockFetch();
    const adapter = new AsanaTaskTrackerClient("secret");
    (adapter as unknown as { asanaClient: object }).asanaClient = {
      getAttachments: async () => [
        { gid: "1", name: "../../evil.sh", download_url: "https://files.example/x" },
      ],
    };

    await adapter.downloadAttachments("1200000000000001", outputDir);

    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get("Authorization")).toBeNull();
    expect(readdirSync(outputDir)).toEqual(["evil.sh"]);
  });

  test("Trello keeps a traversing attachment name inside the output directory", async () => {
    mockFetch();
    const adapter = new TrelloTaskTrackerClient("k", "t");
    (adapter as unknown as { trelloClient: object }).trelloClient = {
      getCardAttachments: async () => [
        { id: "1", name: "../../evil.sh", url: "https://files.example/x", isUpload: true },
      ],
      downloadAttachment: async () => new ArrayBuffer(1),
    };

    await adapter.downloadAttachments("abc12345", outputDir);

    expect(readdirSync(outputDir)).toEqual(["evil.sh"]);
  });

  test("Trello sends its credential only to the download endpoint on its own hosts", async () => {
    mockFetch((url) =>
      url.endsWith("/redirected.txt")
        ? new Response(null, { status: 302, headers: { Location: "https://cdn.example/x" } })
        : new Response("bytes"),
    );
    const client = new TrelloClient({ apiKey: "k", apiToken: "t" });
    const download = "/1/cards/c1/attachments/a1/download";
    const trusted = [
      `https://trello.com${download}/a.txt`,
      `https://api.trello.com${download}/redirected.txt`,
    ];
    const untrusted = [
      `http://trello.com${download}/a.txt`,
      `https://trello.com.attacker.example${download}/a.txt`,
      `https://trello.com@attacker.example${download}/a.txt`,
      `https://trello.com:8443${download}/a.txt`,
      `https://trello.com${download}/../../../../members/me`,
      "https://trello.com/c/abc12345",
    ];

    for (const url of [...trusted, ...untrusted]) await client.downloadAttachment(url);

    const header = 'OAuth oauth_consumer_key="k", oauth_token="t"';
    expect(calls.map((c) => c.headers.get("Authorization"))).toEqual([
      header,
      header,
      null, // The redirect target.
      ...untrusted.map(() => null),
    ]);
  });

  test("GitLab keeps encoded traversal inside the output directory", async () => {
    mockFetch();
    const adapter = new GitLabTaskTrackerClient("pat", "acme/webapp");

    await adapter.downloadAttachmentsFromContent(
      "https://gitlab.com/acme/webapp/uploads/0123456789abcdef0123456789abcdef/..%2F..%2Fevil.sh",
      outputDir,
    );

    expect(readdirSync(outputDir)).toEqual(["evil.sh"]);
  });

  test("GitLab drops PRIVATE-TOKEN when redirected off the instance", async () => {
    mockFetch((url) =>
      url.startsWith("https://gitlab.com/")
        ? new Response(null, { status: 302, headers: { Location: "https://cdn.example/a.png" } })
        : new Response("bytes"),
    );
    const adapter = new GitLabTaskTrackerClient("pat", "acme/webapp");

    await adapter.downloadAttachmentsFromContent(
      "https://gitlab.com/acme/webapp/uploads/0123456789abcdef0123456789abcdef/a.png",
      outputDir,
    );

    expect(calls.map((c) => c.headers.get("PRIVATE-TOKEN"))).toEqual(["pat", null]);
  });

  test("GitLab never turns a crafted link into another API request", async () => {
    mockFetch();
    const adapter = new GitLabTaskTrackerClient("pat", "acme/webapp");
    const secret = "0123456789abcdef0123456789abcdef";

    const result = await adapter.downloadAttachmentsFromContent(
      [
        "https://gitlab.com/api/v4/projects/42/variables?x=/uploads/a",
        `https://gitlab.com/api/v4/projects/42/variables?x=/uploads/${secret}/a`,
        `https://gitlab.com/api/v4/projects/42/variables#/uploads/${secret}/a`,
        "https://gitlab.com/acme/uploads/../../api/v4/projects/42/variables/DEPLOY_KEY",
        "https://gitlab.com/acme/uploads/%2e%2e/%2E%2E/api/v4/projects/42/variables/DEPLOY_KEY",
        `https://gitlab.com/api/v4/projects/42/uploads/${secret}/a`,
        "https://gitlab.com/acme/webapp/uploads/not-a-secret/a",
        `https://gitlab.com/acme/webapp/uploads/${secret}/a/../../../../../api/v4/user`,
      ].join("\n"),
      outputDir,
    );

    expect(calls).toEqual([]);
    expect(result.size).toBe(0);
  });

  test("GitLab downloads uploads through the configured project's API", async () => {
    mockFetch();
    const adapter = new GitLabTaskTrackerClient("pat", "acme/webapp", {
      baseUrl: "https://host.example/gitlab",
    });
    const secret = "0123456789abcdef0123456789abcdef";

    await adapter.downloadAttachmentsFromContent(
      [
        `https://host.example/gitlab/acme/webapp/uploads/${secret}/a%20b.png`,
        `https://host.example/gitlab/-/project/7/uploads/${secret}/c.png?x=1`,
      ].join("\n"),
      outputDir,
    );

    const api = `https://host.example/gitlab/api/v4/projects/acme%2Fwebapp/uploads/${secret}`;
    expect(calls.map((c) => c.url)).toEqual([`${api}/a%20b.png`, `${api}/c.png`]);
  });

  test.each(["/users/sign_in", "/api/v4/projects/42/variables"])(
    "GitLab keeps the token off a same-instance redirect to %s and saves no HTML page",
    async (location) => {
      mockFetch((url) =>
        url.includes("/uploads/")
          ? new Response(null, { status: 302, headers: { Location: location } })
          : new Response("<html>Sign in</html>", {
              headers: { "Content-Type": "text/html; charset=utf-8" },
            }),
      );
      const adapter = new GitLabTaskTrackerClient("pat", "acme/webapp");

      const result = await adapter.downloadAttachmentsFromContent(
        "https://gitlab.com/acme/webapp/uploads/0123456789abcdef0123456789abcdef/shot.png",
        outputDir,
      );

      expect(calls.map((c) => c.headers.get("PRIVATE-TOKEN"))).toEqual(["pat", null]);
      expect(result.size).toBe(0);
    },
  );

  test("GitHub ignores links that normalize away from an attachment path", async () => {
    mockFetch();
    const adapter = new GitHubTaskTrackerClient("token", "acme", "webapp");

    await adapter.downloadAttachmentsFromContent(
      [
        "https://github.com/user-attachments/assets/../../acme/secret",
        "https://github.com/user-attachments/files/%2e%2e/%2E%2E/acme/secret",
        "https://github.com/user-attachments/assets/..%2F..%2Facme/secret",
      ].join("\n"),
      outputDir,
    );

    expect(calls).toEqual([]);
  });

  test("GitHub keeps the token off a redirect to another github.com path", async () => {
    mockFetch((url) =>
      url.includes("/user-attachments/")
        ? new Response(null, { status: 302, headers: { Location: "/acme/secret" } })
        : new Response("bytes"),
    );
    const adapter = new GitHubTaskTrackerClient("token", "acme", "webapp");

    await adapter.downloadAttachmentsFromContent(
      "https://github.com/user-attachments/assets/1111",
      outputDir,
    );

    expect(calls.map((c) => c.headers.get("Authorization"))).toEqual(["Bearer token", null]);
  });

  test("Jira ignores attachment links to other hosts in content", async () => {
    mockFetch();
    const client = new JiraClient("https://acme.atlassian.net", "a@example.com", "token");

    const result = await client.downloadAttachmentsFromContent(
      "https://attacker.example/rest/api/3/attachment/content/1",
      outputDir,
    );

    expect(result.size).toBe(0);
    expect(calls).toEqual([]);
  });

  test("Azure DevOps sends the PAT only to the organization's hosts", async () => {
    mockFetch();
    const client = new AzureDevOpsClient({ organization: "acme", pat: "pat", defaultProject: "p" });

    await expect(client.downloadAttachment("https://attacker.example/a")).rejects.toThrow(
      "outside Azure DevOps",
    );
    expect(calls).toEqual([]);

    await client.downloadAttachment("https://dev.azure.com/acme/_apis/wit/attachments/1");
    await client.downloadAttachment("https://acme.visualstudio.com/_apis/wit/attachments/1");
    expect(calls.every((c) => c.headers.has("Authorization"))).toBe(true);
  });
});
