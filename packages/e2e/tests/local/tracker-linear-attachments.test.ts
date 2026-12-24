/**
 * Linear attachment downloads: the Linear credential goes only to
 * `https://uploads.linear.app`, and files stay inside the output directory.
 *
 * Covers `downloadAttachments` / `downloadAttachmentsFromContent` in
 * `packages/code/src/lib/trackers/linear/linear-task-tracker-client.ts`, with
 * `fetchWithPinnedAuth` and `resolveAttachmentPath` underneath, over real HTTP
 * against loopback fakes.
 */

import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { isolatedEnvironment } from "../../helpers/environment";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { checkedCommand, command, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import { FakeLinearTracker } from "../../providers/fake-linear";
import { FakeUploadHost } from "../../providers/fake-linear-uploads";

const PRELOAD = join(import.meta.dir, "../../helpers/linear-uploads-redirect-preload.cjs");
const DRIVER = join(import.meta.dir, "../../helpers/linear-attachment-download.ts");

const UPLOADS = "https://uploads.linear.app";
const FOREIGN = "https://attacker.e2e.invalid";

interface Fakes {
  apiKey: string;
  tracker: FakeLinearTracker;
  uploads: FakeUploadHost;
  foreign: FakeUploadHost;
  environment: () => Record<string, string>;
  stop: () => void;
}

function startFakes(): Fakes {
  const apiKey = `lin_api_e2e_${crypto.randomUUID().replace(/-/g, "")}`;
  const tracker = new FakeLinearTracker({ apiKey });
  const uploads = new FakeUploadHost(apiKey);
  const foreign = new FakeUploadHost(apiKey);
  return {
    apiKey,
    tracker,
    uploads,
    foreign,
    environment: () => ({
      ...tracker.environment(),
      E2E_LINEAR_UPLOADS_URL: uploads.url,
      E2E_FOREIGN_HOST_URL: foreign.url,
      NO_PROXY: "127.0.0.1,localhost",
    }),
    stop: () => {
      tracker.stop();
      uploads.stop();
      foreign.stop();
    },
  };
}

/**
 * Create an issue with one attachment per case the download code must handle,
 * plus an upload and a foreign image embedded in its description.
 */
async function seedIssue({ tracker, uploads, foreign }: Fakes, marker: string): Promise<string> {
  const attachments = [
    { title: "spec.txt", url: `${UPLOADS}/ws/spec` },
    { title: "foreign.txt", url: `${FOREIGN}/direct` },
    { title: "lookalike.txt", url: "https://uploads.linear.app.attacker.e2e.invalid/lookalike" },
    { title: "plain-http.txt", url: "http://uploads.linear.app/plain-http" },
    { title: "redirected.txt", url: `${UPLOADS}/ws/redirect` },
    { title: "../../escape.txt", url: `${UPLOADS}/ws/traversal` },
    { title: "..", url: `${UPLOADS}/ws/dot-dot` },
  ];
  const issue = await tracker.createTicket({
    title: "Expand the greeting",
    body: [
      "Change the greeting to Hello, world! and run bun test.",
      marker,
      `![screenshot](${UPLOADS}/ws/embedded.png)`,
      `![tracking pixel](${FOREIGN}/embedded-foreign.png)`,
    ].join("\n\n"),
    attachments,
  });

  uploads.file("/ws/spec", "spec body");
  uploads.redirect("/ws/redirect", `${FOREIGN}/redirect-target`);
  uploads.file("/ws/traversal", "traversal body");
  uploads.file("/ws/dot-dot", "dot-dot body");
  uploads.file("/ws/embedded.png", "embedded body");
  foreign.file("/redirect-target", "signed CDN body");
  // Would be saved if the product ever requested them.
  for (const path of ["/direct", "/lookalike", "/plain-http", "/embedded-foreign.png"]) {
    foreign.file(path, "foreign body");
  }
  return issue.key;
}

/** Every file below `root`, as absolute paths. */
function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((entry) => join(root, entry))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
}

test("Linear attachment downloads pin the credential to uploads.linear.app and stay in the output dir", async () => {
  const root = mkdtempSync(join(tmpdir(), "devintern-e2e-linear-uploads-"));
  let fakes: Fakes | undefined;
  try {
    fakes = startFakes();
    const key = await seedIssue(fakes, "download scenario");
    // Two levels below `sandbox`, so `../../escape.txt` would stay observable.
    const sandbox = join(root, "sandbox");
    const outputDir = join(sandbox, "task", "attachments");
    mkdirSync(sandbox);

    const result = await command(
      [process.execPath, "--preload", PRELOAD, DRIVER, key, outputDir],
      root,
      { ...isolatedEnvironment(root), ...fakes.environment() },
      60_000,
    );
    expect(result.stderr).not.toContain(fakes.apiKey);
    expect(result.exitCode).toBe(0);

    const expected = {
      "spec.txt": "spec body",
      // The redirect is followed, like Linear's signed CDN URLs, without the key.
      "redirected.txt": "signed CDN body",
      // A traversing title is reduced to its base name.
      "escape.txt": "traversal body",
      // `..` is unusable, so the URL's base name is used.
      "dot-dot": "dot-dot body",
      "embedded.png": "embedded body",
    };
    const sources = {
      "spec.txt": "spec",
      "redirected.txt": "redirect",
      "escape.txt": "traversal",
      "dot-dot": "dot-dot",
      "embedded.png": "embedded.png",
    };
    expect(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "")).toEqual(
      Object.fromEntries(
        Object.entries(sources).map(([name, path]) => [
          `${UPLOADS}/ws/${path}`,
          join(outputDir, name),
        ]),
      ),
    );
    expect(filesUnder(sandbox).sort()).toEqual(
      Object.keys(expected)
        .map((name) => join(outputDir, name))
        .sort(),
    );
    for (const [name, body] of Object.entries(expected)) {
      expect(readFileSync(join(outputDir, name), "utf8")).toBe(body);
    }
    expect(filesUnder(root).filter((path) => basename(path) === "escape.txt")).toEqual([
      join(outputDir, "escape.txt"),
    ]);

    expect(fakes.uploads.requests).toEqual(
      ["spec", "redirect", "traversal", "dot-dot", "embedded.png"].map((name) => ({
        path: `/ws/${name}`,
        authorization: "expected",
      })),
    );
    // The redirect hop is the only request any foreign URL ever receives.
    expect(fakes.foreign.requests).toEqual([{ path: "/redirect-target", authorization: "none" }]);
    expect(fakes.tracker.unexpectedOperations).toEqual([]);
  } finally {
    try {
      fakes?.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 90_000);

test.skipIf(!existsSync(cliPath))(
  "built CLI run on a Linear issue downloads its uploads without sending the credential to a foreign host",
  async () => {
    const run = new FixtureWorkspace();
    let fakes: Fakes | undefined;
    try {
      fakes = startFakes();
      const marker = `E2EDESCRIPTIONMARKER${crypto.randomUUID().replace(/-/g, "")}`;
      const key = await seedIssue(fakes, marker);
      const remote = join(run.root, "remote.git");
      await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
      await run.prepare(remote, "test-token", {
        ...fakes.environment(),
        E2E_EXPECT_DESCRIPTION_MARKER: marker,
      });

      const result = await run.runTask({ taskRef: key, bunArgs: ["--preload", PRELOAD] });
      expect(`${result.stdout}${result.stderr}`).not.toContain(fakes.apiKey);
      expect(result.exitCode).toBe(0);
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);

      // Direct attachments first, then the upload embedded in the description.
      expect(fakes.uploads.requests).toEqual(
        ["spec", "redirect", "traversal", "dot-dot", "embedded.png"].map((name) => ({
          path: `/ws/${name}`,
          authorization: "expected",
        })),
      );
      expect(fakes.foreign.requests).toEqual([{ path: "/redirect-target", authorization: "none" }]);

      const files = filesUnder(run.root);
      const saved = ["spec.txt", "redirected.txt", "escape.txt", "dot-dot", "embedded.png"];
      const attachmentDir = `${sep}${key.toLowerCase()}${sep}attachments`;
      const specFile = files.find((path) => path.endsWith(`${attachmentDir}${sep}spec.txt`));
      expect(specFile).toBeDefined();
      const outputDir = dirname(specFile!);
      expect(files.filter((path) => saved.includes(basename(path))).sort()).toEqual(
        saved.map((name) => join(outputDir, name)).sort(),
      );
      expect(readFileSync(specFile!, "utf8")).toBe("spec body");

      const agentInput = readFileSync(join(dirname(outputDir), "task-details.md"), "utf8");
      for (const name of saved) expect(agentInput).toContain(`](${join(outputDir, name)})`);
      expect(agentInput).not.toContain(`${UPLOADS}/ws/`);
      expect(fakes.tracker.unexpectedOperations).toEqual([]);
    } finally {
      try {
        fakes?.stop();
      } finally {
        run.dispose();
      }
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);
