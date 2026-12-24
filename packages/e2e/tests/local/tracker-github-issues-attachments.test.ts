/**
 * GitHub Issues attachment downloads: the GitHub token goes only to GitHub's
 * upload URLs, and a failed download leaves the original link for the agent.
 *
 * Covers `downloadAttachmentsFromContent` in
 * `packages/code/src/lib/trackers/github/github-task-tracker-client.ts` through
 * a built one-shot run: issue body and comment, `downloadTaskAttachments`, and
 * the saved agent prompt, over real HTTP against loopback fakes.
 */

import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FixtureWorkspace, cliPath } from "../../helpers/fixture-workspace";
import { checkedCommand, AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import { FakeGitHubIssues } from "../../providers/fake-github-issues";
import { FakeUploadHost } from "../../providers/fake-linear-uploads";

const API_PRELOAD = join(import.meta.dir, "../../helpers/github-api-redirect-preload.cjs");
const UPLOADS_PRELOAD = join(import.meta.dir, "../../helpers/github-uploads-redirect-preload.cjs");

const ASSETS = "https://github.com/user-attachments/assets";
const IMAGES = "https://user-images.githubusercontent.com";
const STORAGE = "https://signed-storage.e2e.invalid";

/** Every file below `root`, as absolute paths. */
function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((entry) => join(root, entry))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
}

test.skipIf(!existsSync(cliPath))(
  "built CLI run on a GitHub issue downloads its uploads and sends the token only to GitHub upload URLs",
  async () => {
    const run = new FixtureWorkspace();
    let github: FakeGitHubIssues | undefined;
    let uploads: FakeUploadHost | undefined;
    let foreign: FakeUploadHost | undefined;
    try {
      github = new FakeGitHubIssues([]);
      const credential = `Bearer ${github.token}`;
      uploads = new FakeUploadHost(credential);
      foreign = new FakeUploadHost(credential);

      const id = crypto.randomUUID();
      const files = [
        { url: `${ASSETS}/${id}`, name: id, body: "asset body" },
        { url: `${IMAGES}/1/diagram.png`, name: "diagram.png", body: "diagram body" },
        { url: `${IMAGES}/1/shot.png`, name: "shot.png", body: "first shot" },
        { url: `${ASSETS}/signed`, name: "signed", body: "signed storage body" },
        // Only in the comment; shares its basename with the description's image.
        { url: `${IMAGES}/2/shot.png`, name: "shot-2.png", body: "second shot" },
      ];
      const failing = [`${ASSETS}/missing`, `${IMAGES}/3/broken.png`];
      const untouched = [
        "http://github.com/user-attachments/assets/plain-http",
        `http://user-images.githubusercontent.com/4/plain-http.png`,
        "https://github.com.e2e.invalid/user-attachments/assets/lookalike",
        "https://user-images.githubusercontent.com.e2e.invalid/4/lookalike.png",
        `${ASSETS}/..%2F..%2Fescape`,
        `${ASSETS}/..%5C..%5Cbackslash`,
        // Normalizes to a github.com path outside `user-attachments`.
        `${ASSETS}/../../e2e-org/fixture/raw/main/dot-segments`,
        "https://github.com/e2e-org/fixture/blob/main/README.md",
      ];

      for (const file of files) {
        if (file.name === "signed") continue;
        uploads.file(new URL(file.url).pathname, file.body);
      }
      const signedPath = "/bucket/signed-object";
      uploads.redirect(
        "/user-attachments/assets/signed",
        `${STORAGE}${signedPath}?X-Signature=fixture`,
      );
      foreign.file(signedPath, "signed storage body");
      uploads.fail("/user-attachments/assets/missing", 404);
      uploads.fail("/3/broken.png", 500);

      const marker = `E2EDESCRIPTIONMARKER${id.replace(/-/g, "")}`;
      const commentMarker = `E2ECOMMENTMARKER${id.replace(/-/g, "")}`;
      const [asset, diagram, shot, signed, secondShot] = files.map((file) => file.url);
      const issue = github.createIssue(
        "Expand the greeting",
        [
          "Change the greeting to Hello, world! and run bun test.",
          marker,
          `[spec](${asset})`,
          `<img alt="diagram" src="${diagram}">`,
          `![first shot](${shot})`,
          `[signed](${signed})`,
          ...[...failing, ...untouched].map((url, index) => `[link ${index}](${url})`),
        ].join("\n\n"),
        [],
      );
      const seeded = await fetch(`${github.url}/repos/${github.slug}/issues/${issue}/comments`, {
        method: "POST",
        headers: { authorization: credential },
        body: JSON.stringify({
          // Repeats the asset URL, which must be fetched once.
          body: `${commentMarker}\n\n![second shot](${secondShot})\n\n[spec again](${asset})`,
        }),
      });
      expect(seeded.status).toBe(201);

      const remote = join(run.root, "remote.git");
      await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
      await run.prepare(remote, "test-token", {
        TASK_TRACKER: "github",
        GITHUB_REPO: github.slug,
        GITHUB_TOKEN: github.token,
        E2E_GITHUB_API_URL: github.url,
        E2E_GITHUB_UPLOADS_URL: uploads.url,
        E2E_FOREIGN_HOST_URL: foreign.url,
        E2E_EXPECT_DESCRIPTION_MARKER: marker,
        E2E_EXPECT_COMMENT_MARKER: commentMarker,
        NO_PROXY: "127.0.0.1,localhost",
      });

      const result = await run.runTask({
        taskRef: String(issue),
        bunArgs: ["--preload", API_PRELOAD, "--preload", UPLOADS_PRELOAD],
      });
      const output = `${result.stdout}${result.stderr}`;
      expect(output).not.toContain(github.token);
      expect(result.exitCode).toBe(0);
      // The fake agent also fails the run unless both markers reach its prompt.
      expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);

      // Each upload once, description before comment, every first hop with the
      // token. Nothing else, so no lookalike was requested at all.
      expect(uploads.requests).toEqual(
        [
          `/user-attachments/assets/${id}`,
          "/1/diagram.png",
          "/1/shot.png",
          "/user-attachments/assets/signed",
          "/user-attachments/assets/missing",
          "/3/broken.png",
          "/2/shot.png",
        ].map((path) => ({ path, authorization: "expected" })),
      );
      // The only foreign request is the redirect hop, without the token.
      expect(foreign.requests).toEqual([{ path: signedPath, authorization: "none" }]);
      expect(foreign.targets).toEqual([`${signedPath}?X-Signature=fixture`]);

      const allFiles = filesUnder(run.root);
      const names = files.map((file) => file.name);
      const assetFile = allFiles.find((path) => basename(path) === id);
      expect(assetFile).toBeDefined();
      const attachmentDir = dirname(assetFile!);
      expect(attachmentDir).toEndWith(join(String(issue), "attachments"));
      // Exactly the good downloads: failed and refused URLs leave no file.
      expect(filesUnder(attachmentDir).sort()).toEqual(
        names.map((name) => join(attachmentDir, name)).sort(),
      );
      for (const file of files) {
        expect(readFileSync(join(attachmentDir, file.name), "utf8")).toBe(file.body);
      }
      const escaped = ["escape", "backslash", "dot-segments", "lookalike", "plain-http"];
      expect(
        allFiles.filter((path) => escaped.some((part) => basename(path).includes(part))),
      ).toEqual([]);

      const prompt = readFileSync(join(dirname(attachmentDir), "task-details.md"), "utf8");
      for (const file of files) {
        const local = join(attachmentDir, file.name);
        // GitHub's pasted screenshots are `<img>` tags, which stay HTML.
        expect(prompt).toContain(file.name === "diagram.png" ? `src="${local}"` : `](${local})`);
        expect(prompt).not.toContain(file.url);
      }
      for (const url of [...failing, ...untouched]) expect(prompt).toContain(`](${url})`);

      for (const path of allFiles) {
        const content = readFileSync(path, "utf8");
        expect({ path, leaked: content.includes(github.token) }).toEqual({ path, leaked: false });
      }
      expect(github.unexpectedRequests).toEqual([]);
    } finally {
      try {
        github?.stop();
        uploads?.stop();
        foreign?.stop();
      } finally {
        run.dispose();
      }
    }
  },
  AGENT_TEST_TIMEOUT_MS,
);
