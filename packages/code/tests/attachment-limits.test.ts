import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import type { AttachmentLimits } from "@devintern/task-trackers";
import { downloadTaskAttachments } from "../src/lib/task/task-attachments";
import { AsanaTaskTrackerClient } from "../src/lib/trackers/asana/asana-task-tracker-client";
import { AzureDevOpsTaskTrackerClient } from "../src/lib/trackers/azure-devops/azure-devops-task-tracker-client";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import { GitHubTaskTrackerClient } from "../src/lib/trackers/github/github-task-tracker-client";
import { GitLabTaskTrackerClient } from "../src/lib/trackers/gitlab/gitlab-task-tracker-client";
import { JiraTaskTrackerClient } from "../src/lib/trackers/jira/jira-task-tracker-client";
import { LinearTaskTrackerClient } from "../src/lib/trackers/linear/linear-task-tracker-client";
import { TrelloTaskTrackerClient } from "../src/lib/trackers/trello/trello-task-tracker-client";
import type { FormattedTaskDetails } from "../src/types/task-tracker";

const originalFetch = globalThis.fetch;
let attachmentDir: string;
let requests: string[];
let warn: ReturnType<typeof spyOn<Console, "warn">>;
let log: ReturnType<typeof spyOn<Console, "log">>;
/** Answers a download by file name; the default is a small file. */
let respond: (name: string) => Response | undefined;

beforeEach(() => {
  attachmentDir = mkdtempSync(path.join(tmpdir(), "attachment-limits-"));
  requests = [];
  respond = () => undefined;
  warn = spyOn(console, "warn").mockImplementation(() => {});
  log = spyOn(console, "log").mockImplementation(() => {});
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    requests.push(url);
    const name = path.basename(url);
    // Jira reads the name of an embedded file first.
    if (/\/attachment\/\d+$/.test(url)) return Response.json({ filename: `embedded-${name}` });
    return respond(name) ?? new Response("small");
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  warn.mockRestore();
  log.mockRestore();
  rmSync(attachmentDir, { recursive: true, force: true });
});

/** A 100-byte body in 10-byte chunks, without a Content-Length. */
function largeBody(): Response {
  let sent = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ === 10) return controller.close();
        controller.enqueue(new Uint8Array(10));
      },
    }),
  );
}

function stalledBody(): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new Uint8Array(10)),
    }),
  );
}

interface Case {
  name: string;
  /** Directory URL of the uploads; file names are appended. */
  base: string;
  tracker: (urls: string[]) => TaskTrackerClient;
  /** Files are attached to the task, and not only linked in its text. */
  attached: boolean;
}

/** Replace a tracker client's API client, keeping its real download method. */
function patch(tracker: TaskTrackerClient, field: string, methods: object): TaskTrackerClient {
  Object.assign((tracker as unknown as Record<string, object>)[field], methods);
  return tracker;
}

const cases: Case[] = [
  {
    name: "Jira",
    base: "https://acme.atlassian.net/rest/api/3/attachment/content",
    attached: true,
    tracker: (urls) =>
      patch(
        new JiraTaskTrackerClient("https://acme.atlassian.net", "a@example.com", "t"),
        "jiraClient",
        {
          getIssueAttachments: async () =>
            urls.map((url) => ({
              id: path.basename(url),
              filename: path.basename(url),
              content: url,
            })),
        },
      ),
  },
  {
    name: "Trello",
    base: "https://trello.com/1/cards/c1/attachments/a1/download",
    attached: true,
    tracker: (urls) =>
      patch(new TrelloTaskTrackerClient("k", "t"), "trelloClient", {
        getCardAttachments: async () =>
          urls.map((url) => ({ id: url, name: path.basename(url), url, isUpload: true })),
      }),
  },
  {
    name: "Azure DevOps",
    base: "https://dev.azure.com/acme/_apis/wit/attachments",
    attached: true,
    tracker: (urls) =>
      patch(new AzureDevOpsTaskTrackerClient("acme", "pat", "p"), "azureClient", {
        getWorkItemDetail: async () => ({
          relations: urls.map((url) => ({
            rel: "AttachedFile",
            url,
            attributes: { name: path.basename(url) },
          })),
        }),
      }),
  },
  {
    name: "Asana",
    base: "https://files.example",
    attached: true,
    tracker: (urls) =>
      patch(new AsanaTaskTrackerClient("t"), "asanaClient", {
        getAttachments: async () =>
          urls.map((url) => ({
            gid: path.basename(url),
            name: path.basename(url),
            download_url: url,
            permanent_url: url,
          })),
      }),
  },
  {
    name: "Linear",
    base: "https://uploads.linear.app/org",
    attached: true,
    tracker: (urls) =>
      patch(new LinearTaskTrackerClient({ apiKey: "k" }), "linearClient", {
        getIssueByIdentifier: async () => ({
          attachments: urls.map((url) => ({ id: url, title: path.basename(url), url })),
        }),
      }),
  },
  {
    name: "GitHub",
    base: "https://github.com/user-attachments/assets",
    attached: false,
    tracker: () => new GitHubTaskTrackerClient("t", "acme", "webapp"),
  },
  {
    name: "GitLab",
    base: "https://gitlab.com/acme/webapp/uploads/0123456789abcdef0123456789abcdef",
    attached: false,
    tracker: () => new GitLabTaskTrackerClient("t", "acme/webapp"),
  },
];

/** Download files `11`, `22`, ... that are attached and also linked in the task and a comment. */
async function run(
  { base, tracker, attached }: Case,
  names: string[],
  limits: Partial<AttachmentLimits>,
): Promise<string[]> {
  const urls = names.map((name) => `${base}/${name}`);
  const text = urls.map((url) => `![file](${url})`).join("\n");
  const client = tracker(urls);
  // Trello and Asana list their files themselves.
  if (client.listAttachments) client.listAttachments = async () => urls.map(asAttachment);
  const map = await downloadTaskAttachments({
    tracker: client,
    taskKey: client instanceof AsanaTaskTrackerClient ? "1200000000000001" : "ENG-1",
    taskDetails: {
      description: text,
      comments: [{ body: text }],
      attachments: attached ? urls.map(asAttachment) : [],
    } as unknown as FormattedTaskDetails,
    relatedIssues: [],
    attachmentDir,
    limits,
  });
  // The map and the directory agree, so nothing partial is left behind.
  expect([...map.values()].map((file) => path.basename(file)).sort()).toEqual(
    readdirSync(attachmentDir).sort(),
  );
  for (const file of map.values()) expect(readFileSync(file, "utf8")).toBe("small");
  return [...map.keys()].map((url) => path.basename(url));
}

function asAttachment(url: string) {
  return { id: url, filename: path.basename(url), content: url };
}

const warnings = () => warn.mock.calls.map((args) => args.join(" "));
const downloadsOf = (name: string) =>
  requests.filter((url) => path.basename(url) === name && !/\/attachment\/\d+$/.test(url));

describe.each(cases)("$name attachment limits", (tracker) => {
  test("an oversized file is skipped with one warning and the others are saved", async () => {
    respond = (name) => (name === "22" ? largeBody() : undefined);

    expect(await run(tracker, ["11", "22", "33"], { maxFileBytes: 50 })).toEqual(["11", "33"]);

    expect(warnings()).toEqual([
      "⚠️  Could not download attachment 22: larger than the 50 bytes limit per file",
    ]);
    expect(downloadsOf("22")).toHaveLength(1);
  });

  test("a stalled file is skipped with one warning and the others are saved", async () => {
    respond = (name) => (name === "11" ? stalledBody() : undefined);

    expect(await run(tracker, ["11", "22"], { timeoutMs: 100 })).toEqual(["22"]);

    expect(warnings()).toEqual([
      "⚠️  Could not download attachment 11: not finished within the 0.1-second limit per file",
    ]);
    expect(downloadsOf("11")).toHaveLength(1);
  });

  test("the run total covers all files", async () => {
    // Two files of 5 bytes fit into 12.
    expect(await run(tracker, ["11", "22", "33"], { maxRunBytes: 12 })).toEqual(["11", "22"]);

    expect(warnings()).toEqual([
      "⚠️  Could not download attachment 33: over the 12 bytes limit for all attachments of a run",
    ]);
  });
});

test("the run total spans attached files and files linked in the text", async () => {
  const base = "https://uploads.linear.app/org";
  const linear = cases.find(({ name }) => name === "Linear")!;
  const map = await downloadTaskAttachments({
    tracker: linear.tracker([`${base}/11`]),
    taskKey: "ENG-1",
    taskDetails: {
      description: `${base}/22 ${base}/33`,
      comments: [],
      attachments: [asAttachment(`${base}/11`)],
    } as unknown as FormattedTaskDetails,
    relatedIssues: [],
    attachmentDir,
    limits: { maxRunBytes: 12 },
  });

  expect([...map.keys()]).toEqual([`${base}/11`, `${base}/22`]);
  expect(warnings()).toEqual([expect.stringContaining("attachment 33: over the 12 bytes limit")]);
});

test("Jira stops retrying a download that timed out", async () => {
  const jira = cases.find(({ name }) => name === "Jira")!;
  respond = (name) =>
    name === "11" ? new Response("", { status: 503, headers: { "Retry-After": "1" } }) : undefined;

  expect(await run(jira, ["11", "22"], { timeoutMs: 100 })).toEqual(["22"]);
  await Bun.sleep(1100);

  expect(warnings()).toEqual([expect.stringContaining("attachment 11: not finished within")]);
  expect(downloadsOf("11")).toHaveLength(1);
});
