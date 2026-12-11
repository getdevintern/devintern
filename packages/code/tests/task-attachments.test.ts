import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import type { LinearClient, LinearIssueDetail } from "@devintern/task-trackers";
import { TaskFormatter } from "../src/lib/task/formatter";
import { downloadTaskAttachments } from "../src/lib/task/task-attachments";
import type { TaskTrackerClient } from "../src/lib/trackers/client";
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
  const prompt = TaskFormatter.formatTaskForAgent(
    taskDetails,
    undefined,
    attachmentMap,
    path.join(root, "task-details.md"),
  );
  return { attachmentMap, prompt };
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
    expect(prompt).toContain("![shot](attachments/image.png) and attachments/spec.txt");
    expect(prompt).toContain("![other](attachments/image-2.png)");
    expect(prompt).toContain("- **[spec.txt](attachments/spec.txt)**\n");
    expect(prompt).not.toContain("uploads.linear.app");
  });

  test.each([
    {
      name: "GitHub",
      tracker: () => new GitHubTaskTrackerClient("token", "acme", "webapp"),
      url: "https://github.com/user-attachments/assets/1111",
    },
    {
      name: "GitLab",
      tracker: () => new GitLabTaskTrackerClient("pat", "acme/webapp"),
      url: "https://gitlab.com/acme/webapp/uploads/hash/shot.png",
    },
  ])("$name: downloads uploads from the description and comments", async ({ tracker, url }) => {
    const commented = url.replace(/[^/]+$/, "from-comment.png");
    const foreign = "https://attacker.example/uploads/x.png";

    const { attachmentMap, prompt } = await materialize(
      tracker(),
      makeTask(`<img src="${url}" /> ![x](${foreign})`),
      [makeComment(`![c](${commented})`)],
    );

    expect(fetched).toEqual([url, commented]);
    expect([...attachmentMap.keys()]).toEqual([url, commented]);
    expect(readdirSync(attachmentDir)).toHaveLength(2);
    expect(prompt).toContain(`<img src="attachments/${path.basename(url)}" />`);
    expect(prompt).toContain("![c](attachments/from-comment.png)");
    expect(prompt).toContain(foreign);
  });
});
