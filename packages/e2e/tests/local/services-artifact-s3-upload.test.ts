/**
 * Pipeline artifacts uploaded with the built-in `files-sdk` uploader to an
 * S3-compatible endpoint by a real worker.
 *
 * The bucket is a loopback fake (`providers/fake-s3.ts`) and the forge a fake
 * GitLab, so the MR note carries the result. Storage settings live in the
 * workspace `.env`; the daemon also carries decoy ambient AWS settings, and a
 * refusing recording proxy proves no other host was contacted.
 */

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVIDENCE_PLUGIN, randomPng } from "../../helpers/artifact-evidence";
import type { RunArtifactsJson } from "../../helpers/artifact-evidence";
import type { FakeGitlabForge } from "../../helpers/fake-gitlab-forge";
import { writePipelineFile } from "../../helpers/pipeline-file";
import { checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import {
  redactSecrets,
  releaseAll,
  startForgeRemote,
  tokenResidue,
} from "../../helpers/tracker-forge-pr";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";
import { randomToken } from "../../helpers/worker-doctor";
import { FakeGitlabArtifacts } from "../../providers/fake-gitlab-artifacts";
import { FakeS3 } from "../../providers/fake-s3";

const cliTest = test.skipIf(!existsSync(cliPath));

const BODY = "Change the greeting to Hello, world! and run bun test.";
const BUCKET = "review-artifacts";
const REGION = "eu-central-1";
const KEY_PREFIX = "e2e/evidence";
/** Never resolved: the URL is only written into the note and the run record. */
const PUBLIC_BASE_URL = "https://artifacts.e2e.invalid/public/";

interface Scenario {
  worker: WorkerFixture;
  forge: FakeGitlabForge;
  gitlab: FakeGitlabArtifacts;
  s3: FakeS3;
  accessKeyId: string;
  /** The ambient AWS settings the daemon carries. */
  decoys: Record<string, string>;
  evidenceDir: string;
  detail: () => string;
  redact: (text: string) => string;
}

async function withScenario(
  options: { omit?: string },
  body: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const gitBin = Bun.which("git");
  if (!gitBin) throw new Error("git is required for the forge fixture");
  const token = randomToken("E2EGITLAB");
  const accessKeyId = randomToken("E2EKEYID");
  // `/` and `+` make the URL-encoded form differ from the plain one.
  const secretAccessKey = `${randomToken("E2ESECRET")}/+x`;
  const decoys = {
    AWS_ACCESS_KEY_ID: randomToken("E2EDECOYID"),
    AWS_SECRET_ACCESS_KEY: randomToken("E2EDECOYSECRET"),
    AWS_SESSION_TOKEN: randomToken("E2EDECOYSESSION"),
    S3_SESSION_TOKEN: randomToken("E2EDECOYS3SESSION"),
    AWS_REGION: "ap-south-1",
  };
  const secrets = [
    token,
    secretAccessKey,
    decoys.AWS_SECRET_ACCESS_KEY,
    decoys.AWS_SESSION_TOKEN,
    decoys.S3_SESSION_TOKEN,
  ];
  const redacted = [...secrets, accessKeyId];
  const redact = (text: string) => redactSecrets(text, redacted);
  const gitlab = new FakeGitlabArtifacts({
    visibility: "private",
    enforce_auth_checks_on_uploads: true,
  });
  let s3: FakeS3 | undefined;
  let proxy: RecordingProxy | undefined;
  let worker: WorkerFixture | undefined;
  let forge: FakeGitlabForge | undefined;
  let failure: unknown;
  try {
    const bucket = new FakeS3(BUCKET);
    s3 = bucket;
    proxy = await startRecordingProxy();
    const w = new WorkerFixture({
      rootPrefix: "devintern-e2e-artifact-s3-",
      repoTomlExtra: { fixture: 'pipeline_file = "pipelines/evidence.json"' },
      env: { ...proxyEnvironment(proxy.url), ...decoys },
    });
    worker = w;
    await w.prepare();
    const settings = {
      DEVINTERN_ARTIFACT_PROVIDER: "s3",
      DEVINTERN_ARTIFACT_ENDPOINT: bucket.endpoint,
      DEVINTERN_ARTIFACT_REGION: REGION,
      DEVINTERN_ARTIFACT_BUCKET: BUCKET,
      DEVINTERN_ARTIFACT_KEY_PREFIX: KEY_PREFIX,
      DEVINTERN_ARTIFACT_PUBLIC_BASE_URL: PUBLIC_BASE_URL,
      DEVINTERN_ARTIFACT_ACCESS_KEY_ID: accessKeyId,
      DEVINTERN_ARTIFACT_SECRET_ACCESS_KEY: secretAccessKey,
    };
    writeFileSync(
      join(w.workspaceDir, ".env"),
      Object.entries(settings)
        .filter(([name]) => name !== options.omit)
        .map(([name, value]) => `${name}=${value}\n`)
        .join(""),
    );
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
        { use: "evidence", from: evidenceDir, recordEnv: Object.keys(decoys) },
        { use: "finalize" },
      ],
      artifacts: {
        publish: {
          destination: "pr-comment",
          uploader: "files-sdk",
          select: [
            { key: "report", presentation: "inline" },
            { key: "screenshot", presentation: "embed" },
          ],
        },
      },
    });
    const f = await startForgeRemote(w, { gitBin, sourceBranch: "feature/unused", token });
    forge = f;
    f.artifacts = gitlab;
    const detail = () =>
      redact(
        [
          `forge unexpected: ${JSON.stringify(f.unexpected)}`,
          `notes: ${JSON.stringify(gitlab.notes)}`,
          `s3 requests: ${JSON.stringify(bucket.requests.map((r) => ({ ...r, bytes: r.bytes.length })))}`,
          `s3 unexpected: ${JSON.stringify(bucket.unexpectedRequests)}`,
          `runs: ${JSON.stringify(w.runRecords())}`,
          w.tail(),
        ].join("\n"),
      );
    await body({
      worker: w,
      forge: f,
      gitlab,
      s3: bucket,
      accessKeyId,
      decoys,
      evidenceDir,
      detail,
      redact,
    });

    expect(bucket.unexpectedRequests, detail()).toEqual([]);
    expect(f.unexpected, detail()).toEqual([]);
    expect(f.authFailures, detail()).toEqual([]);
    expect(proxy.requests(), detail()).toEqual([]);
    // The native GitLab uploader was never a fallback.
    expect(gitlab.uploads, detail()).toEqual([]);
    const posted = [
      ...gitlab.notes.map((note) => note.body),
      ...f.mergeRequests.map((mr) => mr.description),
      JSON.stringify(w.runRecords()),
    ];
    // The test itself put secrets in these two files.
    const own = ["workspace/.env", "evidence/seen-env.json"];
    expect(
      tokenResidue(w, secrets, posted).filter((place) => !own.includes(place)),
      "credential residue",
    ).toEqual([]);
    expect(w.running, detail()).toBe(true);
  } catch (error) {
    failure = error;
  } finally {
    failure = await releaseAll(
      [
        ["worker fixture", () => worker?.dispose()],
        ["fake GitLab forge", () => forge?.stop()],
        ["fake S3", () => s3?.stop()],
        ["recording proxy", () => proxy?.close()],
      ],
      failure,
      redacted,
    );
  }
  if (failure) throw failure;
}

/** Queue one task, wait for its successful run and MR, and read its artifacts through the CLI. */
async function deliver(s: Scenario, title: string) {
  const { worker, forge } = s;
  const report = `12 checks passed (${crypto.randomUUID()})`;
  const png = randomPng();
  writeFileSync(join(s.evidenceDir, "report.txt"), report);
  writeFileSync(join(s.evidenceDir, "screenshot.png"), png);
  const task = await worker.addTask({ title, body: BODY });
  if (!worker.running) {
    worker.start();
    await worker.waitForReady();
  }
  const settled = await worker.waitForSettled(task.id, 90_000);
  expect(settled.task.status, s.detail()).toBe("done");
  const run = settled.runs.at(-1)!;
  expect(run.status, s.detail()).toBe("succeeded");
  const mrs = forge.mergeRequests.filter(
    (entry) => entry.sourceBranch === `feature/${task.task_key}`,
  );
  expect(mrs, s.detail()).toHaveLength(1);
  expect(run.pr_url, s.detail()).toBe(mrs[0]!.webUrl);
  const notes = s.gitlab.notes.filter((note) => note.mergeRequestIid === mrs[0]!.iid);
  expect(notes, s.detail()).toHaveLength(1);
  const shown = await worker.runCli(["worker", "runs", "artifacts", String(run.id), "--json"]);
  expect(shown.exitCode, s.redact(shown.stderr)).toBe(0);
  const output = `${shown.stdout}\n${shown.stderr}`;
  expect(output === s.redact(output), "no credential in `worker runs artifacts`").toBe(true);
  const artifacts = Object.fromEntries(
    singleJson<RunArtifactsJson>(shown).artifacts.map((artifact) => [artifact.key, artifact]),
  );
  // The object key is content-addressed over the media type and the bytes.
  const digest = createHash("sha256").update("image/png\0").update(png).digest("hex");
  const key = `${KEY_PREFIX}/${digest}/screenshot.png`;
  return { report, png, key, note: notes[0]!.body, artifacts };
}

cliTest(
  "files-sdk artifacts: the PNG lands in the S3 bucket, signed with the configured key, and a 403 is advisory",
  async () => {
    await withScenario({}, async (s) => {
      const { s3 } = s;
      const stored = await deliver(s, "Upload evidence");

      expect([...s3.objects.keys()], s.detail()).toEqual([stored.key]);
      const object = s3.objects.get(stored.key)!;
      expect(object.contentType, s.detail()).toBe("image/png");
      expect(Buffer.from(object.bytes).equals(Buffer.from(stored.png)), s.detail()).toBe(true);
      const url = `${PUBLIC_BASE_URL}${stored.key}`;
      expect(stored.note, s.detail()).toContain(`![Greeting screenshot](${url})`);
      expect(stored.note, s.detail()).toContain(stored.report);
      expect(stored.note, s.detail()).not.toContain(s3.endpoint);
      expect(stored.artifacts.screenshot, s.detail()).toMatchObject({
        available: true,
        upload: { status: "uploaded", url },
      });
      expect(
        s3.requests.map((r) => r.method),
        s.detail(),
      ).toEqual(["PUT"]);
      // The task process really did inherit the ambient AWS settings.
      const seen: unknown = JSON.parse(readFileSync(join(s.evidenceDir, "seen-env.json"), "utf8"));
      expect(Bun.deepEquals(seen, s.decoys), "decoys reached the task process").toBe(true);

      s3.refuseWith = 403;
      const refused = await deliver(s, "Refused upload");
      expect(
        s3.requests.slice(1).map((r) => [r.method, r.key]),
        s.detail(),
      ).toContainEqual(["PUT", refused.key]);
      expect([...s3.objects.keys()], s.detail()).toEqual([stored.key]);
      expect(refused.note, s.detail()).toContain("Captured locally; upload failed:");
      expect(refused.note, s.detail()).toContain("Access Denied");
      expect(refused.note, s.detail()).toContain(refused.report);
      expect(refused.note, s.detail()).not.toContain("![");
      expect(s.worker.logs, s.detail()).toContain("Artifact upload failed (screenshot)");
      expect(refused.artifacts.screenshot, s.detail()).toMatchObject({
        available: true,
        upload: { status: "failed", message: expect.stringContaining("Access Denied") },
      });

      for (const request of s3.requests) {
        expect(request.credential.accessKeyId === s.accessKeyId, "signing access key id").toBe(
          true,
        );
        expect(request.sessionToken === null, "no ambient session token").toBe(true);
        // Not the whole credential: a failed matcher would print the key id.
        const { region, service } = request.credential;
        expect({ region, service }, s.detail()).toEqual({ region: REGION, service: "s3" });
      }
    });
  },
  180_000,
);

cliTest(
  "files-sdk artifacts: a missing bucket setting fails the run before the agent starts",
  async () => {
    await withScenario({ omit: "DEVINTERN_ARTIFACT_BUCKET" }, async (s) => {
      const { worker, forge, s3 } = s;
      const task = await worker.addTask({ title: "No bucket", body: BODY });
      worker.start();
      await worker.waitForReady();
      const settled = await worker.waitForSettled(task.id, 90_000);
      expect(settled.task.status, s.detail()).toBe("failed");
      const run = settled.runs.at(-1)!;
      expect(run.status, s.detail()).toBe("failed");
      const error = "Set DEVINTERN_ARTIFACT_BUCKET for the files-sdk artifact uploader";
      // The durable reason is truncated (here before the variable name); the log is complete.
      expect(run.outcome_reason, s.detail()).toContain('repository "fixture"');
      expect(worker.logs, s.detail()).toContain(error);
      expect(run.pr_url, s.detail()).toBeNull();

      expect(worker.agentInvocations(), s.detail()).toEqual([]);
      const heads = await checkedCommand(
        ["git", "for-each-ref", "--format=%(refname)"],
        worker.remote,
        worker.env,
      );
      expect(heads.trim(), s.detail()).toBe(`refs/heads/${worker.baseBranch}`);
      expect(forge.mergeRequests, s.detail()).toEqual([]);
      expect(s3.requests, s.detail()).toEqual([]);
    });
  },
  150_000,
);
