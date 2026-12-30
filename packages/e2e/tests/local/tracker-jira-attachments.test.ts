/**
 * Jira attachment downloads, fully offline: the Jira credential goes only to
 * the configured site (in OAuth mode, to this site's cloud ID on the Atlassian
 * gateway), and files stay inside the task's attachment directory.
 *
 * One-shot runs of the built CLI cover `jira-attachments.ts` and
 * `JiraConnection.fetchFromSite` (`packages/task-trackers/src/clients`) with
 * `downloadTaskAttachments` on top, up to the prompt the agent receives, and
 * the per-file size and time limits of `attachment-download.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath, FixtureWorkspace } from "../../helpers/fixture-workspace";
import { AGENT_TEST_TIMEOUT_MS, checkedCommand } from "../../helpers/process";
import { proxyEnvironment, startRecordingProxy } from "../../helpers/recording-proxy";
import type { RecordingProxy } from "../../helpers/recording-proxy";
import { FakeAtlassian } from "../../providers/fake-atlassian";
import { FakeJiraTracker } from "../../providers/fake-jira";
import { startDeclaredSizeHost } from "../../providers/fake-jira-attachments";
import type { FakeEndlessBody } from "../../providers/fake-jira-attachments";
import { FakeUploadHost } from "../../providers/fake-linear-uploads";

const ATLASSIAN_PRELOAD = join(import.meta.dir, "../../helpers/atlassian-redirect-preload.cjs");
const TIMEOUT_PRELOAD = join(import.meta.dir, "../../helpers/attachment-timeout-preload.cjs");
const MB = 1024 * 1024;
const GATEWAY = "https://api.atlassian.com/ex/jira";
const PNG = "image/png";

interface Scenario {
  run: FixtureWorkspace;
  jira: FakeJiraTracker;
  /** The media CDN or a foreign host: `localhost`, while the site is `127.0.0.1`. */
  other: FakeUploadHost;
  otherUrl: string;
  proxy: RecordingProxy;
  /** Every form of the credentials that must not leak. */
  secrets: string[];
}

/** Run every cleanup, even after one fails, then report all failures together. */
async function releaseAll(cleanups: Array<() => unknown>): Promise<void> {
  const released = await Promise.allSettled(cleanups.map(async (cleanup) => cleanup()));
  const failures = released.flatMap((step) => (step.status === "rejected" ? [step.reason] : []));
  if (failures.length > 0) throw new AggregateError(failures, "Cleanup left residue");
}

async function withScenario(body: (scenario: Scenario) => Promise<void>): Promise<void> {
  const cleanups: Array<() => unknown> = [];
  try {
    // `+`, `/` and `=` make the URL-encoded form differ from the plain one.
    const apiToken = `e2e+${crypto.randomUUID()}/=`;
    const jira = new FakeJiraTracker({ apiToken });
    cleanups.push(() => jira.cleanup());
    const basic = btoa(`${jira.environment().JIRA_EMAIL}:${apiToken}`);
    const other = new FakeUploadHost(`Basic ${basic}`);
    cleanups.push(() => other.stop());
    const proxy = await startRecordingProxy();
    cleanups.push(() => proxy.close());
    const run = new FixtureWorkspace();
    cleanups.push(() => run.dispose());
    const otherUrl = other.url.replace("127.0.0.1", "localhost");
    await body({ run, jira, other, otherUrl, proxy, secrets: [apiToken, basic] });
  } finally {
    await releaseAll(cleanups);
  }
}

/** Random bytes that are not valid UTF-8, so a text round trip would corrupt them. */
function randomBytes(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xff, 0x00, 0xfe, ...crypto.getRandomValues(new Uint8Array(64))]);
}

/** Every file below `root`, relative to it. */
function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" }).filter((path) =>
    statSync(join(root, path), { throwIfNoEntry: false })?.isFile(),
  );
}

/**
 * Run the built CLI on the issue and check what holds for every scenario: it
 * succeeds, calls the agent once, prints and saves no credential, and sends
 * nothing to a host or route the fakes do not model.
 */
async function runIssue(
  { run, jira, proxy, secrets }: Scenario,
  key: string,
  options: { env?: Record<string, string>; bunArgs?: string[] } = {},
) {
  const remote = join(run.root, "remote.git");
  const promptFile = join(run.root, "agent-prompt.txt");
  await checkedCommand(["git", "init", "--bare", remote], run.root, run.env);
  await run.prepare(remote, "test-token", {
    ...(options.env ?? jira.environment()),
    ...proxyEnvironment(proxy.url),
    E2E_AGENT_PROMPT_FILE: promptFile,
  });

  const result = await run.runTask({ taskRef: key, bunArgs: options.bunArgs });
  const forms = secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
  let output = `${result.stdout}\n${result.stderr}`;
  const leaked = forms.some((secret) => output.includes(secret));
  for (const secret of forms) output = output.replaceAll(secret, "[redacted]");
  expect(leaked, "a credential appears in the CLI output").toBe(false);
  expect(result.exitCode, output).toBe(0);
  expect(run.agentInvocations().map((invocation) => invocation.mode)).toEqual(["implement"]);
  expect(
    filesUnder(run.root).filter((path) => {
      // The OAuth connection the test itself stored.
      if (path === join("workspace", "credentials", "jira.json")) return false;
      const content = readFileSync(join(run.root, path));
      return forms.some((secret) => content.includes(secret));
    }),
  ).toEqual([]);
  expect(jira.unexpectedRequests).toEqual([]);
  expect(jira.unauthorizedRequests).toEqual([]);
  expect(proxy.requests()).toEqual([]);

  const taskDir = join(run.env.DEVINTERN_OUTPUT_DIR!, key.toLowerCase());
  return {
    output,
    prompt: readFileSync(promptFile, "utf8"),
    attachmentDir: join(taskDir, "attachments"),
  };
}

/** The attachment directory holds exactly `files`, and the prompt links each one. */
function expectSaved(
  { prompt, attachmentDir }: { prompt: string; attachmentDir: string },
  files: Record<string, Uint8Array>,
): void {
  expect(readdirSync(attachmentDir).sort()).toEqual(Object.keys(files).sort());
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(attachmentDir, name);
    expect(Buffer.from(bytes).equals(readFileSync(path)), `bytes of ${name}`).toBe(true);
    expect(prompt).toContain(`](${path})`);
  }
}

const createIssue = (jira: FakeJiraTracker, ...paragraphs: string[]) =>
  jira.createTicket({
    title: "Expand the greeting",
    body: ["Change the greeting to Hello, world! and run bun test.", ...paragraphs].join("\n\n"),
  });

test.skipIf(!existsSync(cliPath))(
  "built CLI downloads attached and embedded Jira files, keeping the credential off the media CDN",
  async () => {
    await withScenario(async (scenario) => {
      const { run, jira, other, otherUrl } = scenario;
      const { attachments } = jira;
      const bytes = {
        spec: randomBytes(),
        embedded: randomBytes(),
        comment: randomBytes(),
        escape: randomBytes(),
        sameName: randomBytes(),
        sameNameEmbedded: randomBytes(),
      };
      const embedded = attachments.add({
        filename: "embedded.png",
        mimeType: PNG,
        content: { bytes: bytes.embedded },
      });
      const inComment = attachments.add({
        filename: "comment.png",
        mimeType: PNG,
        version: 2,
        content: { bytes: bytes.comment },
      });
      const sameNameEmbedded = attachments.add({
        filename: "spec.pdf",
        content: { bytes: bytes.sameNameEmbedded },
      });
      const { key: issueKey } = await createIssue(
        jira,
        // Jira renders site-relative links in descriptions.
        `![embedded](${new URL(embedded.url).pathname})`,
        `![same name](${sameNameEmbedded.url})`,
      );
      await jira.addComment(issueKey, `![comment](${inComment.url})`);

      const missing = attachments.add({
        issueKey,
        filename: "missing.txt",
        content: { status: 404 },
      });
      const listed = [
        attachments.add({ issueKey, filename: "spec.pdf", content: { bytes: bytes.spec } }),
        attachments.add({
          issueKey,
          filename: "from-cdn.txt",
          content: { redirect: `${otherUrl}/file/cdn-object?token=signed` },
        }),
        attachments.add({
          issueKey,
          filename: "../../escape.txt",
          content: { bytes: bytes.escape },
        }),
        attachments.add({ issueKey, filename: "..", content: { bytes: randomBytes() } }),
        attachments.add({ issueKey, filename: "spec.pdf", content: { bytes: bytes.sameName } }),
      ];
      other.file("/file/cdn-object", "CDN body");

      const result = await runIssue(scenario, issueKey);

      expectSaved(result, {
        "spec.pdf": bytes.spec,
        "spec-2.pdf": bytes.sameName,
        "spec-3.pdf": bytes.sameNameEmbedded,
        "from-cdn.txt": new TextEncoder().encode("CDN body"),
        ".._.._escape.txt": bytes.escape,
        "embedded.png": bytes.embedded,
        "comment.png": bytes.comment,
      });
      expect(filesUnder(run.root).filter((path) => path.includes("escape.txt"))).toHaveLength(1);
      // The agent keeps the original link to a file that could not be downloaded.
      expect(result.prompt).toContain(`](${missing.url})`);
      // Without `--verbose`, each failure is named once with its reason.
      const warnings = result.output
        .split("\n")
        .filter((line) => line.includes("Could not download"));
      expect(warnings).toEqual([
        expect.stringContaining("attachment missing.txt: HTTP 404"),
        expect.stringContaining("attachment ..: "),
      ]);
      expect(result.output).not.toContain("token=signed");

      // The fake answers 401, not recorded here, unless the Basic credential is
      // the expected one. Attached files come first, the failing one included.
      expect(attachments.requests).toEqual([
        ...[missing, ...listed].map(({ url }) => new URL(url).pathname),
        ...[embedded, sameNameEmbedded, inComment].flatMap(({ url }) => {
          const path = new URL(url).pathname;
          return [path.replace("/content/", "/"), path];
        }),
      ]);
      expect(other.requests).toEqual([{ path: "/file/cdn-object", authorization: "none" }]);
      expect(other.targets).toEqual(["/file/cdn-object?token=signed"]);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "built CLI sends no request for Jira attachment URLs outside the site",
  async () => {
    await withScenario(async (scenario) => {
      const { jira, other, otherUrl } = scenario;
      const { attachments } = jira;
      const content = { bytes: randomBytes() };
      const embedded = attachments.add({ filename: "embedded.png", content, base: otherUrl });
      const { key: issueKey } = await createIssue(jira, `![embedded](${embedded.url})`);
      const foreign = [
        embedded,
        attachments.add({ issueKey, filename: "foreign.txt", content, base: otherUrl }),
        attachments.add({
          issueKey,
          filename: "userinfo.txt",
          content,
          // Starts with the site URL, but the host is the foreign one.
          base: otherUrl.replace("//", `//${new URL(jira.url).host}@`),
        }),
      ];
      const valid = attachments.add({ issueKey, filename: "valid.txt", content });
      // Each would be saved if the product asked for it.
      for (const { url } of foreign) other.file(new URL(url).pathname, "foreign body");

      const result = await runIssue(scenario, issueKey);

      expectSaved(result, { "valid.txt": content.bytes });
      expect(attachments.requests).toEqual([new URL(valid.url).pathname]);
      expect(other.requests).toEqual([]);
      for (const { url } of foreign) expect(result.prompt).toContain(`](${url})`);
      // The foreign host was up and would have recorded a request.
      expect((await fetch(embedded.url)).status).toBe(200);
      expect(other.requests).toHaveLength(1);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "built CLI with Jira OAuth downloads through its own cloud ID and refuses another one on the gateway",
  async () => {
    await withScenario(async (scenario) => {
      const { run, jira } = scenario;
      const { attachments } = jira;
      const atlassian = new FakeAtlassian(jira);
      try {
        const { site } = atlassian;
        scenario.secrets.push(...atlassian.issuedTokens);
        const own = `/ex/jira/${site.id}`;
        const bytes = { site: randomBytes(), gateway: randomBytes() };
        const embedded = attachments.add({
          filename: "site.png",
          mimeType: PNG,
          base: site.url,
          content: { bytes: bytes.site },
        });
        const { key: issueKey } = await createIssue(jira, `![site](${embedded.url})`);
        const refused = [
          "other-cloud",
          // Shares this site's ID as a prefix.
          `${site.id}-other`,
          `${site.id}/../other-cloud`,
        ].map((cloudId, index) =>
          attachments.add({
            issueKey,
            filename: `refused-${index}.txt`,
            base: `${GATEWAY}/${cloudId}`,
            content: { bytes: randomBytes() },
          }),
        );
        const listed = attachments.add({
          issueKey,
          filename: "gateway.txt",
          base: `${GATEWAY}/${site.id}`,
          content: { bytes: bytes.gateway },
        });

        const credentials = join(run.env.DEVINTERN_WORKSPACE_DIR!, "credentials");
        mkdirSync(credentials, { recursive: true, mode: 0o700 });
        writeFileSync(
          join(credentials, "jira.json"),
          JSON.stringify({
            version: 1,
            accessToken: atlassian.accessToken,
            refreshToken: atlassian.refreshToken,
            expiresAt: Date.now() + 3_600_000,
            cloudId: site.id,
            siteUrl: site.url,
            siteName: site.name,
            accountId: "acct-e2e",
            accountName: "DevIntern Bot",
            scopes: ["read:jira-work", "write:jira-work", "offline_access"],
            clientId: "e2e-client",
          }),
          { mode: 0o600 },
        );
        // No site URL, email or API token: the stored connection is the only credential.
        const { TASK_TRACKER, JIRA_DEFAULT_PROJECT_KEY } = jira.environment();
        const result = await runIssue(scenario, issueKey, {
          env: {
            TASK_TRACKER: TASK_TRACKER!,
            JIRA_DEFAULT_PROJECT_KEY: JIRA_DEFAULT_PROJECT_KEY!,
            E2E_ATLASSIAN_URL: atlassian.url,
          },
          bunArgs: ["--preload", ATLASSIAN_PRELOAD],
        });

        expectSaved(result, { "site.png": bytes.site, "gateway.txt": bytes.gateway });
        for (const { url } of refused) expect(result.prompt).toContain(`](${url})`);
        // `gatewayRequests` holds only requests with the current bearer token;
        // any other would be in `unauthorizedRequests`.
        expect(atlassian.gatewayRequests.filter((line) => line.includes("/attachment/"))).toEqual([
          `GET ${own}/rest/api/3/attachment/content/${listed.id}`,
          `GET ${own}/rest/api/3/attachment/${embedded.id}`,
          `GET ${own}/rest/api/3/attachment/content/${embedded.id}`,
        ]);
        expect(atlassian.gatewayRequests.filter((line) => !line.includes(` ${own}/`))).toEqual([]);
        expect(atlassian.unauthorizedRequests).toEqual([]);
      } finally {
        await atlassian.cleanup();
      }
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "built CLI gives up on a stalled Jira attachment and still runs the task",
  async () => {
    await withScenario(async (scenario) => {
      const { run, jira } = scenario;
      const { attachments } = jira;
      const stalledFile = join(run.root, "stall-reached");
      const timerLog = join(run.root, "attachment-timers.log");
      const { key: issueKey } = await createIssue(jira);
      const stalled = attachments.add({
        issueKey,
        filename: "stalled.bin",
        content: { stalled: { onStall: () => writeFileSync(stalledFile, "") } },
      });
      const bytes = randomBytes();
      const healthy = attachments.add({ issueKey, filename: "healthy.txt", content: { bytes } });

      const result = await runIssue(scenario, issueKey, {
        env: {
          ...jira.environment(),
          E2E_ATTACHMENT_STALLED_FILE: stalledFile,
          E2E_ATTACHMENT_TIMER_LOG: timerLog,
        },
        bunArgs: ["--preload", TIMEOUT_PRELOAD],
      });

      // Also proves that no partial `stalled.bin` is left behind.
      expectSaved(result, { "healthy.txt": bytes });
      expect(result.prompt).toContain(`](${stalled.url})`);
      expect(
        result.output.split("\n").filter((line) => line.includes("Could not download")),
      ).toEqual([
        expect.stringContaining(
          "Could not download attachment stalled.bin: not finished within the 5-minute limit per file",
        ),
      ]);
      expect(attachments.requests).toEqual(
        [stalled, healthy].map(({ url }) => new URL(url).pathname),
      );
      // One 5-minute timer per download and no other, so the preload fired the right one.
      expect(readFileSync(timerLog, "utf8")).toBe("armed\nfired\narmed\n");
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

/**
 * Run an issue that lists and embeds one oversized file, ahead of a healthy
 * one. The oversized file must be requested once, reported once and not saved.
 */
async function expectOversizedSkipped(
  scenario: Scenario,
  content: { redirect: string } | { endless: FakeEndlessBody },
): Promise<void> {
  const { attachments } = scenario.jira;
  const big = attachments.add({ filename: "big.bin", content });
  const { key: issueKey } = await createIssue(scenario.jira, `![big](${big.url})`);
  attachments.listOn(issueKey, big.id);
  const bytes = randomBytes();
  const healthy = attachments.add({ issueKey, filename: "healthy.txt", content: { bytes } });

  const result = await runIssue(scenario, issueKey);

  expectSaved(result, { "healthy.txt": bytes });
  expect(result.prompt).toContain(`](${big.url})`);
  expect(result.output.split("\n").filter((line) => line.includes("Could not download"))).toEqual([
    expect.stringContaining(
      "Could not download attachment big.bin: larger than the 100 MB limit per file",
    ),
  ]);
  // No metadata or second content request for the embedded link.
  expect(attachments.requests).toEqual([big, healthy].map(({ url }) => new URL(url).pathname));
}

test.skipIf(!existsSync(cliPath))(
  "built CLI refuses a Jira attachment whose Content-Length is over 100 MB",
  async () => {
    await withScenario(async (scenario) => {
      // The body never arrives, so only the declared size can end the download early.
      const host = await startDeclaredSizeHost(100 * MB + 1);
      try {
        await expectOversizedSkipped(scenario, { redirect: host.url });
        expect(host.requests()).toBe(1);
      } finally {
        host.stop();
      }
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);

test.skipIf(!existsSync(cliPath))(
  "built CLI stops reading a chunked Jira attachment at 100 MB",
  async () => {
    await withScenario(async (scenario) => {
      // The cap is far enough past the limit to tell an early stop from a full read.
      const endless: FakeEndlessBody = { capBytes: 150 * MB, sentBytes: 0 };
      await expectOversizedSkipped(scenario, { endless });
      expect(endless.sentBytes).toBeGreaterThan(100 * MB);
      expect(endless.sentBytes).toBeLessThan(endless.capBytes);
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);
