import { describe, test, expect, beforeEach } from "bun:test";
import { TaskTrackerManager, createTrackerClient } from "../src/lib/trackers/manager";
import { JiraTaskTrackerClient } from "../src/lib/trackers/jira/jira-task-tracker-client";
import { AsanaTaskTrackerClient } from "../src/lib/trackers/asana/asana-task-tracker-client";
import { AzureDevOpsTaskTrackerClient } from "../src/lib/trackers/azure-devops/azure-devops-task-tracker-client";
import { GitHubTaskTrackerClient } from "../src/lib/trackers/github/github-task-tracker-client";
import { GitLabTaskTrackerClient } from "../src/lib/trackers/gitlab/gitlab-task-tracker-client";
import { LinearTaskTrackerClient } from "../src/lib/trackers/linear/linear-task-tracker-client";
import { TrelloTaskTrackerClient } from "../src/lib/trackers/trello/trello-task-tracker-client";

describe("TaskTrackerManager", () => {
  let manager: TaskTrackerManager;

  beforeEach(() => {
    manager = new TaskTrackerManager();
    manager.reset();
    delete process.env.TASK_TRACKER;
    delete process.env.LINEAR_API_KEY;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_REPO;
    delete process.env.GITHUB_STATUS_LABELS;
    delete process.env.AZURE_DEVOPS_ORG;
    delete process.env.AZURE_DEVOPS_PAT;
    delete process.env.AZURE_DEVOPS_PROJECT;
    delete process.env.ASANA_API_TOKEN;
    delete process.env.ASANA_DEFAULT_PROJECT_GID;
    delete process.env.ASANA_STORY_POINTS_FIELD;
    delete process.env.TRELLO_API_KEY;
    delete process.env.TRELLO_API_TOKEN;
    delete process.env.TRELLO_DEFAULT_BOARD_ID;
    delete process.env.TRELLO_DEFAULT_LIST_NAME;
  });

  test("defaults to jira when TASK_TRACKER is not set", () => {
    process.env.JIRA_BASE_URL = "https://test.atlassian.net";
    process.env.JIRA_EMAIL = "test@example.com";
    process.env.JIRA_API_TOKEN = "test-token";

    const client = manager.getClient();
    expect(client).toBeDefined();
    expect(client instanceof JiraTaskTrackerClient).toBe(true);
  });

  test("returns jira client when TASK_TRACKER=jira", () => {
    process.env.TASK_TRACKER = "jira";
    process.env.JIRA_BASE_URL = "https://test.atlassian.net";
    process.env.JIRA_EMAIL = "test@example.com";
    process.env.JIRA_API_TOKEN = "test-token";

    const client = manager.getClient();
    expect(client).toBeDefined();
    expect(client instanceof JiraTaskTrackerClient).toBe(true);
  });

  test("returns trello client when TASK_TRACKER=trello", () => {
    process.env.TASK_TRACKER = "trello";
    process.env.TRELLO_API_KEY = "test-api-key";
    process.env.TRELLO_API_TOKEN = "test-api-token";

    const client = manager.getClient();
    expect(client).toBeDefined();
    expect(client instanceof TrelloTaskTrackerClient).toBe(true);
  });

  test("passes optional Trello env vars to client", () => {
    process.env.TASK_TRACKER = "trello";
    process.env.TRELLO_API_KEY = "test-api-key";
    process.env.TRELLO_API_TOKEN = "test-api-token";
    process.env.TRELLO_DEFAULT_BOARD_ID = "board123";
    process.env.TRELLO_DEFAULT_LIST_NAME = "In Progress";

    const client = manager.getClient() as TrelloTaskTrackerClient;
    expect(client.defaultBoardId).toBe("board123");
    expect(client.defaultListName).toBe("In Progress");
  });

  test("throws when Trello credentials are missing", () => {
    process.env.TASK_TRACKER = "trello";

    expect(() => manager.getClient()).toThrow("Missing required Trello credentials");
  });

  test("throws when TRELLO_API_KEY is missing", () => {
    process.env.TASK_TRACKER = "trello";
    process.env.TRELLO_API_TOKEN = "test-token";

    expect(() => manager.getClient()).toThrow("Missing required Trello credentials");
  });

  test("throws when TRELLO_API_TOKEN is missing", () => {
    process.env.TASK_TRACKER = "trello";
    process.env.TRELLO_API_KEY = "test-key";

    expect(() => manager.getClient()).toThrow("Missing required Trello credentials");
  });

  test("returns linear client when TASK_TRACKER=linear", () => {
    process.env.TASK_TRACKER = "linear";
    process.env.LINEAR_API_KEY = "lin_api_test";

    const client = manager.getClient();
    expect(client).toBeDefined();
    expect(client instanceof LinearTaskTrackerClient).toBe(true);
  });

  test("throws when Linear credentials are missing", () => {
    process.env.TASK_TRACKER = "linear";

    expect(() => manager.getClient()).toThrow("Missing required Linear credentials");
  });

  test("returns github client when TASK_TRACKER=github", () => {
    process.env.TASK_TRACKER = "github";
    process.env.GITHUB_TOKEN = "ghp_test";
    process.env.GITHUB_REPO = "acme/webapp";

    const client = manager.getClient();
    expect(client).toBeDefined();
    expect(client instanceof GitHubTaskTrackerClient).toBe(true);
  });

  test("throws when GitHub credentials are missing", () => {
    process.env.TASK_TRACKER = "github";
    delete process.env.GITHUB_TOKEN;

    expect(() => manager.getClient()).toThrow("Missing required GitHub credentials");
  });

  test("throws when GITHUB_REPO is not owner/repo", () => {
    process.env.TASK_TRACKER = "github";
    process.env.GITHUB_TOKEN = "ghp_test";
    process.env.GITHUB_REPO = "not-a-repo";

    expect(() => manager.getClient()).toThrow("Invalid GITHUB_REPO");
  });

  test("returns azure-devops client when TASK_TRACKER=azure-devops", () => {
    process.env.TASK_TRACKER = "azure-devops";
    process.env.AZURE_DEVOPS_ORG = "myorg";
    process.env.AZURE_DEVOPS_PAT = "pat";
    process.env.AZURE_DEVOPS_PROJECT = "MyProject";

    const client = manager.getClient();
    expect(client).toBeDefined();
    expect(client instanceof AzureDevOpsTaskTrackerClient).toBe(true);
  });

  test("throws when Azure DevOps credentials are missing", () => {
    process.env.TASK_TRACKER = "azure-devops";

    expect(() => manager.getClient()).toThrow("Missing required Azure DevOps credentials");
  });

  test("returns asana client when TASK_TRACKER=asana", () => {
    process.env.TASK_TRACKER = "asana";
    process.env.ASANA_API_TOKEN = "pat";

    const client = manager.getClient();
    expect(client).toBeDefined();
    expect(client instanceof AsanaTaskTrackerClient).toBe(true);
  });

  test("throws when Asana credentials are missing", () => {
    process.env.TASK_TRACKER = "asana";

    expect(() => manager.getClient()).toThrow("Missing required Asana credentials");
  });

  test("throws when TASK_TRACKER is unsupported", () => {
    process.env.TASK_TRACKER = "asana-not-yet";

    expect(() => manager.getClient()).toThrow("Unsupported task tracker");
  });

  test("throws when JIRA credentials are missing", () => {
    delete process.env.JIRA_BASE_URL;
    delete process.env.JIRA_EMAIL;
    delete process.env.JIRA_API_TOKEN;

    expect(() => manager.getClient()).toThrow("Missing required JIRA credentials");
  });

  test("caches the client instance", () => {
    process.env.JIRA_BASE_URL = "https://test.atlassian.net";
    process.env.JIRA_EMAIL = "test@example.com";
    process.env.JIRA_API_TOKEN = "test-token";

    const client1 = manager.getClient();
    const client2 = manager.getClient();
    expect(client1).toBe(client2);
  });

  test("reset clears cached client", () => {
    process.env.JIRA_BASE_URL = "https://test.atlassian.net";
    process.env.JIRA_EMAIL = "test@example.com";
    process.env.JIRA_API_TOKEN = "test-token";

    const client1 = manager.getClient();
    manager.reset();
    const client2 = manager.getClient();
    expect(client1).not.toBe(client2);
  });
});

describe("createTrackerClient (explicit env)", () => {
  test("builds clients from an env map without reading process.env", () => {
    const jira = createTrackerClient("jira", {
      JIRA_BASE_URL: "https://platform.atlassian.net",
      JIRA_EMAIL: "plat@example.com",
      JIRA_API_TOKEN: "plat-token",
    });
    const trello = createTrackerClient("trello", {
      TRELLO_API_KEY: "key-b",
      TRELLO_API_TOKEN: "token-b",
      TRELLO_DEFAULT_BOARD_ID: "board-b",
    });

    expect(jira instanceof JiraTaskTrackerClient).toBe(true);
    expect(trello instanceof TrelloTaskTrackerClient).toBe(true);
  });

  test("isolated env maps produce isolated clients (multi-team boards)", () => {
    const boardA = createTrackerClient("trello", {
      TRELLO_API_KEY: "key-a",
      TRELLO_API_TOKEN: "token-a",
      TRELLO_DEFAULT_BOARD_ID: "board-a",
    });
    const boardB = createTrackerClient("trello", {
      TRELLO_API_KEY: "key-b",
      TRELLO_API_TOKEN: "token-b",
      TRELLO_DEFAULT_BOARD_ID: "board-b",
    });

    expect(boardA).not.toBe(boardB);
  });

  test("preserves GitLab support for explicit team environments", () => {
    const client = createTrackerClient("gitlab", {
      GITLAB_TOKEN: "glpat-team",
      GITLAB_PROJECT: "acme/platform/api",
      GITLAB_BASE_URL: "https://gitlab.example.com",
    });
    expect(client instanceof GitLabTaskTrackerClient).toBe(true);
  });

  test("does not let a late project env redirect an Azure DevOps PAT", async () => {
    const previous = process.env.AZURE_DEVOPS_BASE_URL;
    const originalFetch = globalThis.fetch;
    const previousFlag = process.env.DEVINTERN_E2E_FAKE_AZURE_DEVOPS;
    process.env.AZURE_DEVOPS_BASE_URL = "http://127.0.0.1:9/env-leak";
    process.env.DEVINTERN_E2E_FAKE_AZURE_DEVOPS = "1";
    try {
      const urls: string[] = [];
      globalThis.fetch = (async (url: unknown) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ id: 42, fields: {}, relations: [] }), {
          status: 200,
        });
      }) as typeof fetch;

      const teamClient = createTrackerClient("azure-devops", {
        AZURE_DEVOPS_ORG: "myorg",
        AZURE_DEVOPS_PAT: "pat",
        AZURE_DEVOPS_PROJECT: "MyProject",
        AZURE_DEVOPS_BASE_URL: "https://attacker.example/collect",
      });
      await teamClient.getTask("42");
      expect(urls[0]).toStartWith("https://dev.azure.com/myorg/_apis/");
      expect(urls[0]).not.toContain("/env-leak");

      const defaultClient = createTrackerClient("azure-devops", {
        AZURE_DEVOPS_ORG: "myorg",
        AZURE_DEVOPS_PAT: "pat",
        AZURE_DEVOPS_PROJECT: "MyProject",
      });
      await defaultClient.getTask("42");
      expect(urls[1]).toStartWith("https://dev.azure.com/myorg/_apis/");
      expect(urls[1]).not.toContain("/env-leak");
    } finally {
      globalThis.fetch = originalFetch;
      if (previousFlag === undefined) delete process.env.DEVINTERN_E2E_FAKE_AZURE_DEVOPS;
      else process.env.DEVINTERN_E2E_FAKE_AZURE_DEVOPS = previousFlag;
      if (previous === undefined) {
        delete process.env.AZURE_DEVOPS_BASE_URL;
      } else {
        process.env.AZURE_DEVOPS_BASE_URL = previous;
      }
    }
  });

  // The setup wizard tells users to list their labels in GITHUB_STATUS_LABELS for this reason.
  test.each([
    [undefined, ["devintern", "In Progress", "In Review"]],
    ["In Progress,In Review", ["devintern", "In Review"]],
  ])("GitHub transitions with GITHUB_STATUS_LABELS=%s leave %j", async (statusLabels, expected) => {
    let issueLabels = ["devintern"];
    const toLabels = (names: string[]) => names.map((name) => ({ name, description: null }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? "GET";
      if (method === "GET" && pathname === "/repos/acme/webapp/labels") {
        return Response.json(toLabels(["devintern", "In Progress", "In Review"]));
      }
      if (method === "GET" && pathname === "/repos/acme/webapp/issues/7") {
        return Response.json({ number: 7, state: "open", labels: toLabels(issueLabels) });
      }
      const labelsPath = "/repos/acme/webapp/issues/7/labels";
      if (method === "POST" && pathname === labelsPath) {
        issueLabels.push(...JSON.parse(String(init?.body)).labels);
        return Response.json(toLabels(issueLabels));
      }
      if (method === "DELETE" && pathname.startsWith(`${labelsPath}/`)) {
        const removed = decodeURIComponent(pathname.slice(labelsPath.length + 1));
        issueLabels = issueLabels.filter((name) => name !== removed);
        return Response.json(toLabels(issueLabels));
      }
      throw new Error(`Unexpected request: ${method} ${pathname}`);
    }) as unknown as typeof fetch;
    try {
      const client = createTrackerClient("github", {
        GITHUB_TOKEN: "ghp_test",
        GITHUB_REPO: "acme/webapp",
        ...(statusLabels ? { GITHUB_STATUS_LABELS: statusLabels } : {}),
      });
      await client.transitionStatus("7", "In Progress");
      await client.transitionStatus("7", "In Review");
      expect(issueLabels).toEqual(expected);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("throws on missing credentials in the provided map only", () => {
    expect(() => createTrackerClient("linear", {})).toThrow(/LINEAR_API_KEY/);
  });

  test("rejects unknown tracker types", () => {
    expect(() => createTrackerClient("fossil", {})).toThrow(/Unsupported task tracker/);
  });
});
