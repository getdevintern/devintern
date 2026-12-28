import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import {
  downloadAttachmentList,
  downloadAttachmentsFromContent,
} from "./src/clients/jira-attachments.ts";
import { JiraConnection } from "./src/clients/jira-connection.ts";

const SITE = "https://acme.atlassian.net";
const originalFetch = globalThis.fetch;
const connection = new JiraConnection({ baseUrl: SITE, email: "a@example.com", apiToken: "tok" });

let outputDir: string;
let requests: string[];
let warn: ReturnType<typeof spyOn<Console, "warn">>;

const contentUrl = (id: string, version = 3) =>
  `${SITE}/rest/api/${version}/attachment/content/${id}`;

const attachment = (id: string, filename: string, content = contentUrl(id)) => ({
  id,
  filename,
  content,
  size: 1,
  mimeType: "image/png",
  created: "2026-01-01T00:00:00.000+0000",
  author: { displayName: "Reporter" },
});

/** Serve metadata from `names`, and `bytes of <id>` as content unless `respond` answers. */
function mockJira(
  names: Record<string, string> = {},
  respond: (id: string) => Response | undefined = () => undefined,
): void {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    requests.push(url);
    const id = url.match(/(\d+)$/)?.[1] ?? "";
    if (!url.includes("/content/")) {
      return names[id] ? Response.json({ filename: names[id] }) : new Response("", { status: 403 });
    }
    return respond(id) ?? new Response(`bytes of ${id}`);
  }) as typeof fetch;
}

const warnings = () => warn.mock.calls.map((args) => args.join(" "));

/** Content of the file each URL points at. */
const saved = (map: Map<string, string>) =>
  Object.fromEntries([...map].map(([url, file]) => [url, readFileSync(file, "utf8")]));

beforeEach(() => {
  outputDir = mkdtempSync(path.join(tmpdir(), "jira-attachments-"));
  requests = [];
  warn = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  warn.mockRestore();
  rmSync(outputDir, { recursive: true, force: true });
});

describe("Jira attachment file names", () => {
  test.each([
    ["the same name", "image.png", "image.png", ["image-2.png", "image.png"]],
    ["names equal after sanitizing", "a b.png", "a?b.png", ["a_b-2.png", "a_b.png"]],
    ["names that differ only in case", "Shot.png", "shot.png", ["Shot.png", "shot-2.png"]],
  ])("keeps both files with %s", async (_case, first, second, files) => {
    mockJira();

    const map = await downloadAttachmentList(
      connection,
      "ACME-1",
      [attachment("1", first), attachment("2", second)],
      outputDir,
    );

    expect(readdirSync(outputDir).sort()).toEqual(files);
    expect(saved(map)).toEqual({
      [contentUrl("1")]: "bytes of 1",
      [contentUrl("2")]: "bytes of 2",
    });
    expect(warnings()).toEqual([]);
  });

  test("keeps a direct and an embedded file with one name", async () => {
    mockJira({ "2": "image.png" });
    const direct = await downloadAttachmentList(
      connection,
      "ACME-1",
      [attachment("1", "image.png")],
      outputDir,
    );

    const map = await downloadAttachmentsFromContent(
      connection,
      `<img src="${contentUrl("2")}">`,
      outputDir,
      direct,
    );

    expect(saved(map)).toEqual({
      [contentUrl("1")]: "bytes of 1",
      [contentUrl("2")]: "bytes of 2",
    });
  });

  test("saves one attachment once when it is embedded under another URL form", async () => {
    mockJira({ "1": "image.png" });
    const direct = await downloadAttachmentList(
      connection,
      "ACME-1",
      [attachment("1", "image.png")],
      outputDir,
    );

    const map = await downloadAttachmentsFromContent(
      connection,
      `<img src="${contentUrl("1", 2)}"> <img src="https://attacker.example/rest/api/3/attachment/content/1">`,
      outputDir,
      direct,
    );

    expect(readdirSync(outputDir)).toEqual(["image.png"]);
    expect([...map.keys()]).toEqual([contentUrl("1"), contentUrl("1", 2)]);
    expect(requests.some((url) => url.includes("attacker.example"))).toBe(false);
  });
});

describe("failed Jira attachment downloads", () => {
  test("names a 404 once and downloads the others", async () => {
    mockJira({ "2": "gone.png" }, (id) =>
      id === "2" ? new Response("", { status: 404 }) : undefined,
    );
    const direct = await downloadAttachmentList(
      connection,
      "ACME-1",
      [attachment("1", "a.png"), attachment("2", "gone.png"), attachment("3", "b.png")],
      outputDir,
    );
    // Pasted images are attached and embedded, so the second pass fails too.
    const map = await downloadAttachmentsFromContent(
      connection,
      `<img src="${contentUrl("2")}">`,
      outputDir,
      direct,
    );

    expect([...map.keys()]).toEqual([contentUrl("1"), contentUrl("3")]);
    expect(warnings()).toEqual([expect.stringMatching(/attachment gone\.png: HTTP 404( |$)/)]);
  });

  test("names an embedded file by id when its metadata is refused", async () => {
    mockJira();

    await downloadAttachmentsFromContent(connection, contentUrl("7"), outputDir);

    expect(warnings()).toEqual([expect.stringMatching(/attachment 7: HTTP 403( |$)/)]);
  });

  test("prints no signed URL, credential or control character", async () => {
    mockJira({}, (id) => {
      if (id === "1") throw new Error("Cannot reach https://cdn.example/f?X-Amz-Signature=s3cret");
      return new Response(null, {
        status: 302,
        headers: { location: "https://[bad/f?X-Amz-Signature=s3cret" },
      });
    });

    await downloadAttachmentList(
      connection,
      "ACME-1",
      [attachment("1", "a\n\u001b[31m.png"), attachment("2", "b.png")],
      outputDir,
    );

    expect(warnings()).toHaveLength(2);
    expect(warnings()[0]).toContain("Cannot reach [url]");
    expect(warnings()[1]).toContain("b.png: invalid URL");
    for (const line of warnings()) expect(line).not.toMatch(/s3cret|dG9r|[\n\u001b]/);
  });
});
