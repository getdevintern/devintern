/**
 * Trello attachments, fully offline: a built CLI run downloads the files
 * uploaded to a card, with the `Authorization: OAuth …` header Trello's download
 * endpoint requires sent to that endpoint only.
 *
 * Covers `TrelloClient.downloadAttachment` and `saveAttachments` below
 * `downloadTaskAttachments`, up to the prompt the agent receives.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { FOREIGN, runWithAttachments } from "../../helpers/attachment-run";
import { cliPath } from "../../helpers/fixture-workspace";
import { AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import { FakeTrelloTracker } from "../../providers/fake-trello";

const CARD = "/1/cards/5f0000000000000000000001/attachments";

test.skipIf(!existsSync(cliPath))(
  "built CLI downloads files uploaded to a Trello card, with the credential kept on Trello's hosts",
  async () => {
    const apiKey = `key${crypto.randomUUID().replace(/-/g, "")}`;
    const apiToken = `ATTA${crypto.randomUUID().replace(/-/g, "")}`;
    const tracker = new FakeTrelloTracker({ apiKey, apiToken });
    const paths = {
      spec: `${CARD}/a1/download/spec.txt`,
      sameName: `${CARD}/a2/download/spec.txt`,
      redirected: `${CARD}/a3/download/redirected.txt`,
      escape: `${CARD}/a4/download/escape.txt`,
      missing: `${CARD}/a5/download/missing.txt`,
    };
    const missingUrl = `https://trello.com${paths.missing}`;

    await runWithAttachments({
      tracker,
      credential: `OAuth oauth_consumer_key="${apiKey}", oauth_token="${apiToken}"`,
      secrets: [apiKey, apiToken],
      routes: ({ uploads }) => [
        ["https://trello.com/", `${uploads.url}/`],
        ["https://api.trello.com/", `${uploads.url}/`],
      ],
      seed: async ({ uploads, foreign }) => {
        const { key } = await tracker.createTicket({
          title: "Expand the greeting",
          body: `Change the greeting to Hello, world!\n\n![inline](https://trello.com${paths.spec})`,
        });
        // Renamed on the card: the saved file keeps the original name.
        tracker.addUpload(key, `https://trello.com${paths.spec}`, "Spec", "spec.txt");
        tracker.addUpload(key, `https://api.trello.com${paths.sameName}`, "spec.txt");
        tracker.addUpload(key, `https://trello.com${paths.redirected}`, "redirected.txt");
        tracker.addUpload(key, `https://trello.com${paths.escape}`, "../../escape.txt");
        tracker.addUpload(key, missingUrl, "missing.txt");
        // Trello's older uploads live on a storage host.
        tracker.addUpload(key, `${FOREIGN}/legacy.txt`, "legacy.txt");
        // Not the download endpoint, though on Trello's host.
        tracker.addUpload(key, "https://trello.com/1/members/me", "members.txt");
        const link = new URLSearchParams({ url: `${FOREIGN}/pull/7`, name: "A linked page" });
        const credentials = new URLSearchParams({ key: apiKey, token: apiToken });
        const attached = await fetch(`${tracker.url}/cards/${key}/attachments?${credentials}`, {
          method: "POST",
          body: link,
        });
        expect(attached.status).toBe(201);
        uploads.file(paths.spec, "spec body");
        uploads.file(paths.sameName, "other spec body");
        uploads.redirect(paths.redirected, `${FOREIGN}/object?signature=signed`);
        uploads.file(paths.escape, "escape body");
        uploads.fail(paths.missing, 404);
        uploads.fail("/1/members/me", 401);
        foreign.file("/object", "storage body");
        foreign.file("/legacy.txt", "legacy body");
        foreign.file("/pull/7", "a web page");
        return key;
      },
      check: ({ saved, prompt, local, warnings }, { uploads, foreign }) => {
        expect(saved).toEqual({
          "spec.txt": "spec body",
          "spec-2.txt": "other spec body",
          "redirected.txt": "storage body",
          "escape.txt": "escape body",
          "legacy.txt": "legacy body",
        });
        for (const name of Object.keys(saved)) expect(prompt).toContain(`](${local(name)})`);
        // An image embedded in the description is a card attachment too.
        expect(prompt).toContain(`![inline](${local("spec.txt")})`);
        expect(prompt).toContain(`](${missingUrl})`);
        expect(warnings).toEqual([
          expect.stringContaining("attachment missing.txt: HTTP 404"),
          expect.stringContaining("attachment members.txt: HTTP 401"),
        ]);
        expect(uploads.requests).toEqual([
          ...Object.values(paths).map((path) => ({ path, authorization: "expected" as const })),
          { path: "/1/members/me", authorization: "none" },
        ]);
        expect(foreign.requests).toEqual([
          { path: "/object", authorization: "none" },
          { path: "/legacy.txt", authorization: "none" },
        ]);
      },
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);
