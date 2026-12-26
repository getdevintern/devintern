/**
 * Pipeline artifacts published to a GitLab merge request by a real worker.
 *
 * A workspace `pipeline_file` runs a local plugin step that registers a text
 * report and a PNG. `artifacts.publish` selects the report as text in the note
 * and the PNG as an upload through the native GitLab uploader. The forge is a
 * loopback fake (`providers/fake-gitlab-artifacts.ts` serves the uploads and
 * notes), and a refusing recording proxy proves nothing else was contacted.
 *
 * The second publication comes from `worker cancel` right after the first note
 * landed, then `worker add --resume`, which continues the cancelled run's branch
 * and so meets its open MR again.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { FakeGitlabForge, FakeGitlabMergeRequest } from "../../helpers/fake-gitlab-forge";
import { writePipelineFile } from "../../helpers/pipeline-file";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  countOccurrences,
  mergeRequestPosts,
  redactSecrets,
  releaseAll,
  startForgeRemote,
  tokenResidue,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerInjectedTask, WorkerRunRecord } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";
import { randomToken } from "../../helpers/worker-doctor";
import { FakeGitlabArtifacts } from "../../providers/fake-gitlab-artifacts";

const cliTest = test.skipIf(!existsSync(cliPath));

const MARKER = "<!-- devintern:artifacts:v1 -->";
const BODY = "Change the greeting to Hello, world! and run bun test.";
/** Neither is the forge's own user, whose notes are the only ones DevIntern may edit. */
const REVIEWER = 42;
const OTHER_BOT = 43;

/** Copies the test's evidence files into the run output and registers them. */
const EVIDENCE_PLUGIN = `import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export default {
  name: "evidence",
  create(config: { from: string }) {
    return {
      name: "evidence",
      async run(context: any) {
        mkdirSync(context.outputDir, { recursive: true });
        for (const [key, file, title, kind, mediaType] of [
          ["report", "report.txt", "Test report", "report", "text/plain"],
          ["screenshot", "screenshot.png", "Greeting screenshot", "image", "image/png"],
        ]) {
          const path = join(context.outputDir, file);
          copyFileSync(join(config.from, file), path);
          await context.artifacts.addFile({ key, path, title, kind, mediaType });
        }
        return { kind: "continue" };
      },
    };
  },
};
`;

/** A valid 1x1 PNG of a random colour, so each run uploads different bytes. */
function randomPng(): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const typed = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(data.length, 0);
    frame.writeUInt32BE(crc32(typed), 4);
    return Buffer.concat([frame.subarray(0, 4), typed, frame.subarray(4)]);
  };
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const pixel = Buffer.from([0, ...crypto.getRandomValues(new Uint8Array(3))]);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(pixel)),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}

/** The `worker runs artifacts <id> --json` fields this suite reads. */
interface RunArtifactsJson {
  artifacts: Array<{
    key: string;
    available: boolean;
    publication?: { status: string; commentId?: number };
    upload?: { status: string; url?: string; message?: string };
  }>;
}

interface Scenario {
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  gitlab: FakeGitlabArtifacts;
  /** Write the evidence the next run registers. */
  writeEvidence: () => { report: string; png: Uint8Array };
  /** Start the worker; without a task query it only starts when work is queued. */
  start: () => Promise<void>;
  /** Wait for the task's latest run to succeed, with one MR on its branch. */
  delivered: (
    task: WorkerInjectedTask,
  ) => Promise<{ run: WorkerRunRecord; mr: FakeGitlabMergeRequest }>;
  /** The run's artifacts by key, as the CLI reports them. */
  artifacts: (run: WorkerRunRecord) => Promise<Record<string, RunArtifactsJson["artifacts"][0]>>;
  detail: () => string;
}

async function withScenario(
  media: FakeGitlabArtifacts["media"],
  presentation: "inline" | "collapsed",
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the forge fixture");
  // `/` and `+` make the URL-encoded form differ from the plain one.
  const token = `${randomToken("E2EGITLAB")}/+x`;
  const gitlab = new FakeGitlabArtifacts(media);
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let forge: FakeGitlabForge | undefined;
  let failure: unknown;
  try {
    proxy = await startRecordingProxy();
    const w = new WorkerFixture({
      rootPrefix: "devintern-e2e-worker-gitlab-artifacts-",
      repoTomlExtra: { fixture: 'pipeline_file = "pipelines/evidence.json"' },
      env: proxyEnvironment(proxy.url),
    });
    worker = w;
    await w.prepare();
    const evidenceDir = join(w.root, "evidence");
    const pipelinesDir = join(w.workspaceDir, "pipelines");
    mkdirSync(evidenceDir);
    mkdirSync(join(pipelinesDir, "steps"), { recursive: true });
    writeFileSync(join(pipelinesDir, "steps", "evidence.ts"), EVIDENCE_PLUGIN);
    writePipelineFile(pipelinesDir, "evidence.json", {
      plugins: ["./steps/evidence.ts"],
      steps: [
        { use: "implement" },
        { use: "commit" },
        { use: "evidence", from: evidenceDir },
        { use: "finalize" },
      ],
      artifacts: {
        publish: {
          destination: "pr-comment",
          uploader: "gitlab",
          select: [
            { key: "report", presentation },
            { key: "screenshot", presentation: "embed" },
          ],
        },
      },
    });
    const f = await startForgeRemote(w, { gitBin, sourceBranch: "feature/unused", token });
    forge = f;
    f.artifacts = gitlab;
    const detail = () =>
      redactSecrets(
        [
          `forge requests: ${JSON.stringify(f.requests)}`,
          `forge unexpected: ${JSON.stringify(f.unexpected)}`,
          `notes: ${JSON.stringify(gitlab.notes)}`,
          `note writes: ${JSON.stringify(gitlab.noteWrites)}`,
          `uploads: ${JSON.stringify(gitlab.uploads.map((entry) => ({ ...entry, bytes: entry.bytes.length })))}`,
          `runs: ${JSON.stringify(w.runRecords())}`,
          w.tail(),
        ].join("\n"),
        [token],
      );
    await body({
      worker: w,
      forge: f,
      gitlab,
      detail,
      writeEvidence: () => {
        const report = `12 checks passed (${crypto.randomUUID()})`;
        const png = randomPng();
        writeFileSync(join(evidenceDir, "report.txt"), report);
        writeFileSync(join(evidenceDir, "screenshot.png"), png);
        return { report, png };
      },
      start: async () => {
        if (w.running) return;
        w.start();
        await w.waitForReady();
      },
      delivered: async (task) => {
        const settled = await w.waitForSettled(task.id, 90_000);
        expect(settled.task.status, detail()).toBe("done");
        const run = settled.runs.at(-1)!;
        expect(run.status, detail()).toBe("succeeded");
        const mrs = f.mergeRequests.filter(
          (entry) => entry.sourceBranch === `feature/${task.task_key}`,
        );
        expect(mrs, detail()).toHaveLength(1);
        expect(run.pr_url, detail()).toBe(mrs[0]!.webUrl);
        return { run, mr: mrs[0]! };
      },
      artifacts: async (run) => {
        const shown = await w.runCli(["worker", "runs", "artifacts", String(run.id), "--json"]);
        expect(shown.exitCode, redactSecrets(shown.stderr, [token])).toBe(0);
        const { artifacts } = singleJson<RunArtifactsJson>(shown);
        return Object.fromEntries(artifacts.map((artifact) => [artifact.key, artifact]));
      },
    });

    expect(f.unexpected, detail()).toEqual([]);
    expect(f.authFailures, detail()).toEqual([]);
    expect(proxy.requests(), detail()).toEqual([]);
    const posted = [
      ...gitlab.notes.map((note) => note.body),
      ...f.mergeRequests.map((mr) => mr.description),
    ];
    expect(tokenResidue(w, [token], posted), "credential residue").toEqual([]);
    expect(w.running, detail()).toBe(true);
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake GitLab forge", () => forge?.stop()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      [token],
    );
  }
  if (failure) throw failure;
}

/** The upload request was multipart with exactly this PNG in `file`. */
function expectPngUpload(s: Scenario, index: number, png: Uint8Array): void {
  const upload = s.gitlab.uploads[index];
  expect(upload, s.detail()).toMatchObject({
    contentType: "multipart/form-data",
    fields: ["file"],
    name: "screenshot.png",
    mediaType: "image/png",
  });
  expect(Buffer.from(upload!.bytes).equals(Buffer.from(png)), s.detail()).toBe(true);
}

cliTest(
  "GitLab artifacts: text and an uploaded PNG appear in one managed MR note with the access notice",
  async () => {
    const media = { visibility: "private", enforce_auth_checks_on_uploads: false } as const;
    await withScenario(media, "collapsed", async (s) => {
      const { gitlab, forge, worker } = s;
      const { report, png } = s.writeEvidence();
      const task = await worker.addTask({ title: "Publish evidence", body: BODY });
      await s.start();
      const { run, mr } = await s.delivered(task);

      expect(gitlab.uploads, s.detail()).toHaveLength(1);
      expectPngUpload(s, 0, png);
      expect(gitlab.notes, s.detail()).toHaveLength(1);
      const note = gitlab.notes[0]!;
      expect(note.mergeRequestIid, s.detail()).toBe(mr.iid);
      expect(note.body, s.detail()).toStartWith(MARKER);
      expect(countOccurrences(note.body, MARKER), s.detail()).toBe(1);
      expect(note.body, s.detail()).toContain(
        `<details>\n<summary>Show artifact</summary>\n\n\`\`\`\n${report}\n\`\`\`\n\n</details>`,
      );
      const url = `${forge.baseUrl}${gitlab.uploads[0]!.fullPath}`;
      expect(note.body, s.detail()).toContain(`![Greeting screenshot](${url})`);
      const notice =
        'Private project: uploads are viewable by anyone with the link ("Require authentication to view media files" is off).';
      expect(note.body, s.detail()).toContain(`_Access: ${notice}_`);
      expect(worker.logs, s.detail()).toContain(
        `Artifact screenshot is viewable by anyone with its link: ${notice}`,
      );
      // Evidence goes to the note only, never to the MR description.
      expect(mr.description, s.detail()).not.toContain(report);
      expect(await s.artifacts(run), s.detail()).toMatchObject({
        report: { available: true, publication: { status: "published", commentId: note.id } },
        screenshot: { available: true, upload: { status: "uploaded", url } },
      });
    });
  },
  150_000,
);

cliTest(
  "GitLab artifacts: a refused upload (413, 403) leaves the MR, the done task and the inline artifact",
  async () => {
    const media = { visibility: "private", enforce_auth_checks_on_uploads: true } as const;
    await withScenario(media, "inline", async (s) => {
      const { gitlab, worker } = s;
      for (const [index, [status, reason]] of (
        [
          [413, "screenshot.png exceeds this GitLab instance's maximum attachment size (413)"],
          [403, "The GitLab code-host token cannot upload files to fixture/repo (403)"],
        ] as const
      ).entries()) {
        gitlab.refuseUploads = status;
        const { report, png } = s.writeEvidence();
        const task = await worker.addTask({ title: `Refused upload ${status}`, body: BODY });
        await s.start();
        const { run, mr } = await s.delivered(task);

        // One attempt per run: a refused upload is not retried.
        expect(gitlab.uploads, s.detail()).toHaveLength(index + 1);
        expectPngUpload(s, index, png);
        const notes = gitlab.notes.filter((note) => note.mergeRequestIid === mr.iid);
        expect(notes, s.detail()).toHaveLength(1);
        const body = notes[0]!.body;
        expect(body, s.detail()).toStartWith(MARKER);
        expect(body, s.detail()).toContain(`\`\`\`\n${report}\n\`\`\``);
        expect(body, s.detail()).toContain(`Captured locally; upload failed: ${reason}`);
        expect(body, s.detail()).not.toContain("![");
        expect(body, s.detail()).not.toContain("_Access:");
        expect(worker.logs, s.detail()).toContain(`Artifact upload failed (screenshot): ${reason}`);
        expect(await s.artifacts(run), s.detail()).toMatchObject({
          report: { available: true, publication: { status: "published" } },
          screenshot: { available: true, upload: { status: "failed", message: reason } },
        });
      }
    });
  },
  180_000,
);

cliTest(
  "GitLab artifacts: a cancelled and resumed task updates DevIntern's own MR note and leaves other people's notes",
  async () => {
    const media = { visibility: "public", enforce_auth_checks_on_uploads: false } as const;
    await withScenario(media, "inline", async (s) => {
      const { gitlab, forge, worker } = s;
      const first = s.writeEvidence();
      const task = await worker.addTask({ title: "Republish evidence", body: BODY });
      // Cancel the first run once its note is on the MR. (Resuming a task that
      // succeeded opens a second MR on GitLab, so it cannot reach this one.)
      gitlab.holdNextNote = true;
      await s.start();
      await worker.waitFor(
        "the first artifact note",
        () => (gitlab.notes.length > 0 ? true : undefined),
        90_000,
      );
      const cancelled = await worker.runCli(["worker", "cancel", task.task_key, "--json"]);
      expect(cancelled.exitCode, cancelled.stderr).toBe(0);
      await worker.waitFor("the cancelled task to settle", () =>
        worker.injectedTask(task.id)?.status === "cancelled" ? true : undefined,
      );
      const mr = forge.mergeRequests[0]!;
      expect(gitlab.notes, s.detail()).toHaveLength(1);
      const own = gitlab.notes[0]!;
      expect(own.body, s.detail()).toContain(first.report);
      expect(own.body, s.detail()).toContain(
        "_Access: Public project: uploads are publicly viewable._",
      );

      // Both predate DevIntern's note, so the list route returns them first.
      const people = [
        gitlab.addNote({
          mergeRequestIid: mr.iid,
          authorId: REVIEWER,
          body: "Looks good, can you attach the report?",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
        gitlab.addNote({
          mergeRequestIid: mr.iid,
          authorId: OTHER_BOT,
          body: `${MARKER}\nEvidence from another person's DevIntern`,
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      ];
      const before = structuredClone(people);

      gitlab.media = { visibility: "internal", enforce_auth_checks_on_uploads: true };
      const second = s.writeEvidence();
      const resumed = await worker.runAdd([
        "--resume",
        task.task_key,
        "--message",
        "Attach the updated report.",
        "--json",
      ]);
      expect(resumed.exitCode, resumed.stderr).toBe(0);
      const again = await s.delivered(task);

      // The second run asked for an MR, was told one exists, and reused it.
      expect(mergeRequestPosts(forge), s.detail()).toBe(2);
      expect(forge.mergeRequests, s.detail()).toHaveLength(1);
      expect(again.mr.iid, s.detail()).toBe(mr.iid);
      expect(gitlab.noteWrites, s.detail()).toEqual([
        { method: "POST", id: own.id },
        { method: "PUT", id: own.id },
      ]);
      expect(gitlab.notes, s.detail()).toHaveLength(3);
      expect(people, s.detail()).toEqual(before);

      expect(gitlab.uploads, s.detail()).toHaveLength(2);
      expectPngUpload(s, 1, second.png);
      expect(own.body, s.detail()).toStartWith(MARKER);
      expect(own.body, s.detail()).toContain(second.report);
      expect(own.body, s.detail()).not.toContain(first.report);
      expect(own.body, s.detail()).toContain(
        `![Greeting screenshot](${forge.baseUrl}${gitlab.uploads[1]!.fullPath})`,
      );
      expect(own.body, s.detail()).not.toContain(gitlab.uploads[0]!.fullPath!);
      expect(own.body, s.detail()).toContain(
        '_Access: Internal project: "Require authentication to view media files" is on, so reviewers must be signed in with project access._',
      );
      expect((await s.artifacts(again.run)).report?.publication, s.detail()).toMatchObject({
        status: "published",
        commentId: own.id,
      });
    });
  },
  180_000,
);
