/**
 * Asana attachments, fully offline: a built CLI run downloads a task's files
 * from their signed URLs, and the token goes to `https://app.asana.com` only.
 *
 * Covers the Asana tracker client's attachment methods and `saveAttachments`
 * below `downloadTaskAttachments`, up to the prompt the agent receives.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { FOREIGN, runWithAttachments } from "../../helpers/attachment-run";
import { cliPath } from "../../helpers/fixture-workspace";
import { AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import { FakeAsanaTracker } from "../../providers/fake-asana";

const permanentUrl = (gid: string) => `https://app.asana.com/app/asana/-/get_asset?asset_id=${gid}`;

test.skipIf(!existsSync(cliPath))(
  "built CLI downloads files attached to an Asana task without sending the token to their storage host",
  async () => {
    const apiToken = `asana-${crypto.randomUUID()}`;
    const tracker = new FakeAsanaTracker({ apiToken });

    await runWithAttachments({
      tracker,
      credential: `Bearer ${apiToken}`,
      secrets: [apiToken, "signature=signed"],
      routes: ({ uploads }) => [["https://app.asana.com/", `${uploads.url}/`]],
      seed: async ({ uploads, foreign }) => {
        const { key } = await tracker.createTicket({
          title: "Expand the greeting",
          body: "Change the greeting to Hello, world!",
        });
        const attach = (gid: string, name: string, url: string | null, subtype = "asana") => ({
          gid,
          name,
          // Asana signs `download_url` anew on every read.
          download_url: () => url && `${url}?signature=signed-${crypto.randomUUID()}`,
          permanent_url: permanentUrl(gid),
          resource_subtype: subtype,
        });
        tracker.attachments.set(key, [
          attach("9001", "spec.txt", `${FOREIGN}/spec`),
          attach("9002", "spec.txt", `${FOREIGN}/same-name`),
          attach("9003", "../../escape.txt", `${FOREIGN}/escape`),
          attach("9004", "hosted.txt", "https://app.asana.com/hosted"),
          attach("9005", "missing.txt", `${FOREIGN}/missing`),
          attach("9006", "in-box.txt", null, "box"),
          attach("9007", "A linked page", `${FOREIGN}/page`, "external"),
        ]);
        foreign.file("/spec", "spec body");
        foreign.file("/same-name", "other spec body");
        foreign.file("/escape", "escape body");
        foreign.fail("/missing", 403);
        foreign.file("/page", "a web page");
        uploads.redirect("/hosted", `${FOREIGN}/object`);
        foreign.file("/object", "hosted body");
        return key;
      },
      check: ({ saved, prompt, local, warnings }, { uploads, foreign }) => {
        expect(saved).toEqual({
          "spec.txt": "spec body",
          "spec-2.txt": "other spec body",
          "escape.txt": "escape body",
          "hosted.txt": "hosted body",
        });
        for (const name of Object.keys(saved)) expect(prompt).toContain(`](${local(name)})`);
        // The agent gets the stable link, not an expired signed one.
        for (const gid of ["9005", "9006"]) expect(prompt).toContain(`](${permanentUrl(gid)})`);
        expect(warnings).toEqual([
          expect.stringContaining("attachment missing.txt: HTTP 403"),
          expect.stringContaining("attachment in-box.txt: Asana provides no download"),
        ]);
        expect(uploads.requests).toEqual([{ path: "/hosted", authorization: "expected" }]);
        expect(foreign.requests).toEqual(
          ["/spec", "/same-name", "/escape", "/object", "/missing"].map((path) => ({
            path,
            authorization: "none",
          })),
        );
      },
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);
