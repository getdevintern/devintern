/**
 * GitLab uploads linked from an issue, fully offline.
 *
 * A one-shot run of the built CLI downloads full-URL uploads in the description
 * and in comments through `GET /projects/:id/uploads/:secret/:filename` with
 * `PRIVATE-TOKEN` (`gitlab-task-tracker-client.ts`, `task-attachments.ts`) and
 * gives the agent the local paths. The second test covers the links that must
 * not be requested and the answers that must not be saved.
 */

import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { checkedCommand, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import { FakeGitLabIssues } from "../../providers/fake-gitlab-issues";
import { FakeUploadHost } from "../../providers/fake-linear-uploads";

const PNG = "image/png";
const SIGN_IN_PAGE = "<!DOCTYPE html><title>Sign in · GitLab</title>";

interface Scenario {
  run: FixtureWorkspace;
  tracker: FakeGitLabIssues;
  /** A second host, addressed as `localhost` while the instance is `127.0.0.1`. */
  other: FakeUploadHost;
  otherUrl: string;
}

async function withScenario(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const tracker = new FakeGitLabIssues();
  let other: FakeUploadHost | undefined;
  let run: FixtureWorkspace | undefined;
  try {
    other = new FakeUploadHost(tracker.token, "private-token");
    run = new FixtureWorkspace();
    const otherUrl = other.url.replace("127.0.0.1", "localhost");
    await body({ run, tracker, other, otherUrl });
  } finally {
    await release([() => tracker.cleanup(), () => other?.stop(), () => run?.dispose()]);
  }
}

/** Release each resource even when an earlier one fails, then report failures. */
async function release(steps: Array<() => unknown>): Promise<void> {
  const released = await Promise.allSettled(steps.map(async (step) => step()));
  const failures = released.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length > 0) throw new AggregateError(failures, "Scenario cleanup failed");
}

function secret(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/** Every file below `root`, as absolute paths. */
function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((entry) => join(root, entry))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
}

/**
 * Run the built CLI on the issue and check what holds for every scenario: it
 * succeeds, calls the agent once, and leaves the token nowhere.
 *
 * @returns The prompt the agent received and the run's attachment directory.
 */
async function runIssue({ run, tracker }: Scenario, iid: number) {
  const remote = join(run.root, "remote.git");
  const promptFile = join(run.root, "agent-prompt.txt");
  await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
  await run.prepare(remote, "test-token", {
    ...tracker.environment(),
    E2E_AGENT_PROMPT_FILE: promptFile,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  });

  const result = await run.runTask({ taskRef: String(iid) });
  const output = `${result.stdout}\n${result.stderr}`;
  expect(result.exitCode, output).toBe(0);
  expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);

  const leaks = [tracker.token, encodeURIComponent(tracker.token)];
  expect(leaks.some((token) => output.includes(token))).toBe(false);
  expect(
    filesUnder(run.root).filter((path) => {
      const content = readFileSync(path);
      return leaks.some((token) => content.includes(token));
    }),
  ).toEqual([]);

  return {
    prompt: readFileSync(promptFile, "utf8"),
    attachmentDir: join(run.env.DEVINTERN_OUTPUT_DIR!, String(iid), "attachments"),
  };
}

test.skipIf(!existsSync(cliPath))(
  "built CLI downloads GitLab uploads through the project uploads API, keeping PRIVATE-TOKEN off a redirect target",
  async () => {
    await withScenario(async (scenario) => {
      const { tracker, other, otherUrl } = scenario;
      const project = `${tracker.baseUrl}/${tracker.projectPath}`;
      // In the order the product meets them: description, then comments.
      const uploads = [
        { url: project, name: "diagram.png", saved: "diagram.png", type: PNG },
        { url: `${project}/-`, name: "diagram.png", saved: "diagram-2.png", type: PNG },
        { url: project, name: "stored.png", saved: "stored.png", type: PNG, redirected: true },
        { url: project, name: "report.html", saved: "report.html", type: "text/html" },
        { url: project, name: "caf%C3%A9.png", saved: "café.png", type: PNG },
        {
          url: `${tracker.baseUrl}/-/project/4242`,
          name: "by-id.png",
          saved: "by-id.png",
          type: PNG,
        },
      ].map((upload) => {
        const id = secret();
        const body = `bytes of ${upload.saved} ${id}`;
        const filename = decodeURIComponent(upload.name);
        if (upload.redirected) {
          other.file(`/objects/${id}`, body);
          tracker.serveUpload(id, filename, { redirect: `${otherUrl}/objects/${id}` });
        } else {
          tracker.serveUpload(id, filename, { body, contentType: upload.type });
        }
        return { ...upload, id, body, link: `${upload.url}/uploads/${id}/${upload.name}` };
      });
      const [first, second, third, fourth, fifth, sixth] = uploads.map((upload) => upload.link);
      const issue = tracker.createIssue({
        title: "Expand the greeting",
        description: [
          "Change the greeting to Hello, world! and run bun test.",
          `![diagram](${first})`,
          `![second diagram](${second})`,
          `![stored](${third})`,
          `[report](${fourth})`,
        ].join("\n\n"),
      });
      tracker.addNote(issue.iid, `See ![menu](${fifth})`);
      tracker.addNote(issue.iid, `And ![by id](${sixth})`);

      const { prompt, attachmentDir } = await runIssue(scenario, issue.iid);

      expect(tracker.uploadRequests).toEqual(
        uploads.map((upload) => ({
          secret: upload.id,
          filename: upload.name,
          privateToken: "expected",
        })),
      );
      const redirected = uploads.find((upload) => upload.redirected)!;
      expect(other.requests).toEqual([
        { path: `/objects/${redirected.id}`, authorization: "none" },
      ]);

      expect(readdirSync(attachmentDir).sort()).toEqual(
        uploads.map((upload) => upload.saved).sort(),
      );
      for (const upload of uploads) {
        const localPath = join(attachmentDir, upload.saved);
        expect(readFileSync(localPath, "utf8")).toBe(upload.body);
        expect(prompt).toContain(`](${localPath})`);
        expect(prompt).not.toContain(upload.id);
      }
      expect(tracker.unexpectedRequests).toEqual([]);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "built CLI requests no foreign or relative GitLab upload links and saves neither sign-in pages, 404s, nor files outside the attachment directory",
  async () => {
    await withScenario(async (scenario) => {
      const { run, tracker, other, otherUrl } = scenario;
      const project = `${tracker.baseUrl}/${tracker.projectPath}`;
      const ids = {
        relative: secret(),
        foreign: secret(),
        api: secret(),
        signIn: secret(),
        missing: secret(),
        escape: secret(),
      };
      const ignored = [
        `/uploads/${ids.relative}/relative.png`,
        `${otherUrl}/${tracker.projectPath}/uploads/${ids.foreign}/foreign.png`,
        `${tracker.baseUrl}/api/v4/projects/4242/uploads/${ids.api}/api.png`,
      ];
      // Each would be saved if the product asked for it under the configured project.
      for (const [id, name] of [
        [ids.relative, "relative.png"],
        [ids.foreign, "foreign.png"],
        [ids.api, "api.png"],
      ] as const) {
        tracker.serveUpload(id, name, { body: "must not be fetched", contentType: PNG });
      }
      const signIn = `${project}/uploads/${ids.signIn}/diagram.png`;
      tracker.serveUpload(ids.signIn, "diagram.png", {
        body: SIGN_IN_PAGE,
        contentType: "text/html; charset=utf-8",
      });
      const missing = `${project}/uploads/${ids.missing}/gone.png`;
      tracker.serveUpload(ids.missing, "gone.png", { status: 404 });
      const escape = `${project}/uploads/${ids.escape}/..%2Fescape.png`;
      tracker.serveUpload(ids.escape, "../escape.png", { body: "escape bytes", contentType: PNG });

      const issue = tracker.createIssue({
        title: "Expand the greeting",
        description: [
          "Change the greeting to Hello, world! and run bun test.",
          ...[...ignored, signIn].map((link) => `![image](${link})`),
        ].join("\n\n"),
      });
      tracker.addNote(issue.iid, `![gone](${missing})\n\n![escape](${escape})`);

      const { prompt, attachmentDir } = await runIssue(scenario, issue.iid);

      expect(tracker.uploadRequests).toEqual(
        [
          [ids.signIn, "diagram.png"],
          [ids.missing, "gone.png"],
          [ids.escape, "..%2Fescape.png"],
        ].map(([id, filename]) => ({ secret: id!, filename: filename!, privateToken: "expected" })),
      );
      expect(other.requests).toEqual([]);

      // The traversing name is reduced to its base name inside the directory.
      const saved = join(attachmentDir, "escape.png");
      expect(readdirSync(attachmentDir)).toEqual(["escape.png"]);
      expect(filesUnder(run.root).filter((path) => basename(path) === "escape.png")).toEqual([
        saved,
      ]);
      expect(readFileSync(saved, "utf8")).toBe("escape bytes");
      expect(prompt).toContain(`](${saved})`);
      expect(prompt).not.toContain(escape);

      for (const link of [...ignored, signIn, missing]) expect(prompt).toContain(`](${link})`);
      expect(tracker.unexpectedRequests).toEqual([]);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);
