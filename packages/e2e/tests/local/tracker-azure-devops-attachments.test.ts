/**
 * Azure DevOps attachments, fully offline: a built CLI run downloads a work
 * item's `AttachedFile` relations, and the PAT goes to the organization's hosts
 * only.
 *
 * Covers the Azure DevOps tracker client's attachment methods and
 * `saveAttachments` below `downloadTaskAttachments`, up to the prompt the agent
 * receives. The run uses the production `https://dev.azure.com` root.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { FOREIGN, runWithAttachments } from "../../helpers/attachment-run";
import { cliPath } from "../../helpers/fixture-workspace";
import { AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import { FakeAzureDevOpsTracker } from "../../providers/fake-azure-devops";

test.skipIf(!existsSync(cliPath))(
  "built CLI downloads files attached to an Azure DevOps work item, with the PAT kept off other hosts",
  async () => {
    const pat = `pat${crypto.randomUUID().replace(/-/g, "")}`;
    const basic = btoa(`:${pat}`);
    const tracker = new FakeAzureDevOpsTracker({ pat });
    const store = `/${tracker.organization}/_apis/wit/attachments`;
    const files = `https://dev.azure.com${store}`;

    await runWithAttachments({
      tracker,
      credential: `Basic ${basic}`,
      secrets: [pat, basic],
      env: { AZURE_DEVOPS_BASE_URL: "", DEVINTERN_E2E_FAKE_AZURE_DEVOPS: "" },
      routes: ({ uploads }) => [
        [files, `${uploads.url}${store}`],
        ["https://dev.azure.com/", `${new URL(tracker.url).origin}/`],
      ],
      seed: async ({ uploads, foreign }) => {
        const { key } = await tracker.createTicket({
          title: "Expand the greeting",
          body: "Change the greeting to Hello, world!",
        });
        const relation = (rel: string, url: string, name?: string) => ({
          op: "add",
          path: "/relations/-",
          value: { rel, url, attributes: { name, resourceSize: 9 } },
        });
        const response = await fetch(`${tracker.url}/_apis/wit/workitems/${key}?api-version=7.0`, {
          method: "PATCH",
          headers: {
            Authorization: `Basic ${basic}`,
            "Content-Type": "application/json-patch+json",
          },
          body: JSON.stringify([
            relation("AttachedFile", `${files}/id-1`, "spec.txt"),
            relation("AttachedFile", `${files}/id-2`, "spec.txt"),
            relation("AttachedFile", `${files}/id-3`, "redirected.txt"),
            relation("AttachedFile", `${files}/id-4`, "../../escape.txt"),
            relation("AttachedFile", `${files}/id-5`, "missing.txt"),
            relation("AttachedFile", `${FOREIGN}/foreign`, "foreign.txt"),
            relation("Hyperlink", `${FOREIGN}/page`),
          ]),
        });
        expect(response.status).toBe(200);
        uploads.file(`${store}/id-1`, "spec body");
        uploads.file(`${store}/id-2`, "other spec body");
        uploads.redirect(`${store}/id-3`, `${FOREIGN}/object`);
        uploads.file(`${store}/id-4`, "escape body");
        uploads.fail(`${store}/id-5`, 404);
        for (const path of ["/object", "/foreign", "/page"]) foreign.file(path, `${path} body`);
        return key;
      },
      check: ({ saved, prompt, local, warnings }, { uploads, foreign }) => {
        expect(saved).toEqual({
          "spec.txt": "spec body",
          "spec-2.txt": "other spec body",
          "redirected.txt": "/object body",
          "escape.txt": "escape body",
        });
        for (const name of Object.keys(saved)) expect(prompt).toContain(`](${local(name)})`);
        for (const url of [`${files}/id-5`, `${FOREIGN}/foreign`]) {
          expect(prompt).toContain(`](${url})`);
        }
        expect(warnings).toEqual([
          expect.stringContaining("attachment missing.txt: HTTP 404"),
          expect.stringContaining("attachment foreign.txt: Refusing to download"),
        ]);
        expect(uploads.requests).toEqual(
          [1, 2, 3, 4, 5].map((id) => ({ path: `${store}/id-${id}`, authorization: "expected" })),
        );
        expect(foreign.requests).toEqual([{ path: "/object", authorization: "none" }]);
      },
    });
  },
  AGENT_TEST_TIMEOUT_MS,
);
