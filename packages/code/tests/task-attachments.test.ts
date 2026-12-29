import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import type { LinearClient, LinearIssueDetail } from "@devintern/task-trackers";
import { TaskFormatter } from "../src/lib/task/formatter";
import { downloadTaskAttachments } from "../src/lib/task/task-attachments";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
import { TrelloTaskTrackerClient } from "../src/lib/trackers/trello/trello-task-tracker-client";
import { GitHubTaskTrackerClient } from "../src/lib/trackers/github/github-task-tracker-client";
import { GitLabTaskTrackerClient } from "../src/lib/trackers/gitlab/gitlab-task-tracker-client";
import { LinearTaskTrackerClient } from "../src/lib/trackers/linear/linear-task-tracker-client";
import type { Comment, Task } from "../src/types/task-tracker";

const originalFetch = globalThis.fetch;
let root: string;
let attachmentDir: string;
let fetched: string[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "task-attachments-"));
  attachmentDir = path.join(root, "attachments");
  fetched = [];
  globalThis.fetch = (async (url: unknown) => {
    fetched.push(String(url));
    return new Response(`body of ${String(url)}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(root, { recursive: true, force: true });
});

function makeTask(description: string, raw: unknown = {}): Task {
  return {
    key: "ENG-42",
    summary: "Fix login bug",
    description,
    issueType: "Issue",
    status: "Todo",
    reporter: "Grace",
    created: "2026-01-01T00:00:00.000Z",
    updated: "2026-01-02T00:00:00.000Z",
    labels: [],
    components: [],
    fixVersions: [],
    raw,
  };
}

function makeComment(body: string): Comment {
  const created = "2026-01-03T00:00:00.000Z";
  return { id: "c1", author: "Ada", body, created, updated: created };
}

/** Run the pipeline's download step and render the agent prompt from its result. */
async function materialize(tracker: TaskTrackerClient, task: Task, comments: Comment[] = []) {
  const taskDetails = tracker.formatTaskDetails(
    task,
    comments,
    tracker.extractLinkedResources(task),
    [],
  );
  const attachmentMap = await downloadTaskAttachments({
    tracker,
    taskKey: task.key,
    taskDetails,
    relatedIssues: [],
    attachmentDir,
  });
  const prompt = TaskFormatter.formatTaskForAgent(taskDetails, undefined, attachmentMap);
  return { attachmentMap, prompt };
}

/** A downloaded file as the prompt should name it. */
function local(name: string): string {
  return path.join(attachmentDir, name);
}

describe("downloadTaskAttachments with markdown-native trackers", () => {
  test("Linear: downloads attachment records and embedded uploads, and links them", async () => {
    const record = "https://uploads.linear.app/org/spec";
    const embedded = "https://uploads.linear.app/org/one/image.png";
    const commented = "https://uploads.linear.app/org/two/image.png";
    const link = "https://figma.com/file/xyz";
    const description = `See ![shot](${embedded}) and ${record}`;
    const issue = {
      identifier: "ENG-42",
      description,
      attachments: [
        { id: "a1", title: "spec.txt", url: record },
        { id: "a2", title: "Design", url: link },
      ],
    } as LinearIssueDetail;
    const tracker = new LinearTaskTrackerClient({ apiKey: "lin_api_test" });
    (tracker as unknown as { linearClient: Partial<LinearClient> }).linearClient = {
      getIssueByIdentifier: async () => issue,
      authorizationHeader: async () => "lin_api_test",
    };

    const { attachmentMap, prompt } = await materialize(tracker, makeTask(description, issue), [
      makeComment(`Also ![other](${commented})`),
    ]);

    expect(fetched).toEqual([record, embedded, commented]);
    expect(Object.fromEntries(attachmentMap)).toEqual({
      [record]: path.join(attachmentDir, "spec.txt"),
      [embedded]: path.join(attachmentDir, "image.png"),
      [commented]: path.join(attachmentDir, "image-2.png"),
    });
    expect(readFileSync(path.join(attachmentDir, "image.png"), "utf8")).toBe(`body of ${embedded}`);
    expect(prompt).toContain(`![shot](${local("image.png")}) and ${local("spec.txt")}`);
    expect(prompt).toContain(`![other](${local("image-2.png")})`);
    expect(prompt).toContain(`- **[spec.txt](${local("spec.txt")})**\n`);
    expect(prompt).not.toContain("uploads.linear.app");
  });

  test.each([
    {
      name: "GitHub",
      tracker: () => new GitHubTaskTrackerClient("token", "acme", "webapp"),
      url: "https://github.com/user-attachments/assets/1111",
      request: (link: string) => link,
    },
    {
      name: "GitLab",
      tracker: () => new GitLabTaskTrackerClient("pat", "acme/webapp"),
      url: "https://gitlab.com/acme/webapp/uploads/0123456789abcdef0123456789abcdef/shot.png",
      request: (link: string) =>
        `https://gitlab.com/api/v4/projects/acme%2Fwebapp/uploads/0123456789abcdef0123456789abcdef/${path.basename(link)}`,
    },
  ])(
    "$name: downloads uploads from the description and comments",
    async ({ tracker, url, request }) => {
      const commented = url.replace(/[^/]+$/, "from-comment.png");
      const foreign = "https://attacker.example/uploads/x.png";

      const { attachmentMap, prompt } = await materialize(
        tracker(),
        makeTask(`<img src="${url}" /> ![x](${foreign})`),
        [makeComment(`![c](${commented})`)],
      );

      expect(fetched).toEqual([request(url), request(commented)]);
      expect([...attachmentMap.keys()]).toEqual([url, commented]);
      expect(readdirSync(attachmentDir)).toHaveLength(2);
      expect(prompt).toContain(`<img src="${local(path.basename(url))}" />`);
      expect(prompt).toContain(`![c](${local("from-comment.png")})`);
      expect(prompt).toContain(foreign);
    },
  );

  test("links resolve from a directory other than the task directory", async () => {
    const url = "https://github.com/user-attachments/assets/2222";
    const task = makeTask(`![a](${url})`);
    const tracker = new GitHubTaskTrackerClient("token", "acme", "webapp");
    // A relative output directory, as with `--output-dir ./out`.
    attachmentDir = path.relative(process.cwd(), attachmentDir);

    const { prompt } = await materialize(tracker, task);
    const rendered = TaskFormatter.formatTaskForAgent(
      { ...tracker.formatTaskDetails(task, [], [], []), renderedDescription: `<img src="${url}">` },
      undefined,
      new Map([[url, path.join(attachmentDir, "2222")]]),
    );

    for (const text of [prompt, rendered]) {
      const target = text.match(/!\[[^\]]*\]\(([^)]+)\)/)![1];
      expect(path.isAbsolute(target)).toBe(true);
      expect(existsSync(path.resolve("/", target))).toBe(true);
    }
  });
});

test("a tracker that fails to list attachments is reported and the run goes on", async () => {
  const tracker = new TrelloTaskTrackerClient("k", "t");
  (tracker as unknown as { trelloClient: object }).trelloClient = {
    getCardAttachments: async () => {
      throw new Error("Unable to connect to https://api.trello.com/1/cards/x?key=k&token=t");
    },
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { attachmentMap, prompt } = await materialize(tracker, makeTask("Fix it"));

    expect(attachmentMap.size).toBe(0);
    expect(prompt).toContain("Fix it");
    expect(warn.mock.calls).toEqual([
      ["⚠️  Could not read the attachments of ENG-42: Unable to connect to [url]"],
    ]);
  } finally {
    warn.mockRestore();
  }
});
