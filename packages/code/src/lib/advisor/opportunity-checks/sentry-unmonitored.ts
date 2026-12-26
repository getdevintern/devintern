/** `sentry-unmonitored`: a repository reports errors to Sentry, and no error monitor reads them. */

import { isAutomationsOnly } from "../../workspace/worker-mode";
import { sentrySdkManifest } from "../sentry-sdk";
import type { OpportunityDraft } from "../types";
import type { OpportunityCheck } from "./check";

const ID = "sentry-unmonitored";

export const sentryUnmonitored: OpportunityCheck = {
  id: ID,
  run: ({ workspace: { config }, filesOf }) => {
    // The worker polls no monitor in this mode.
    if (isAutomationsOnly(config)) return { drafts: [] };
    // A disabled monitor counts too: someone decided about it.
    const monitored = new Set(config.errorMonitors.map((monitor) => monitor.repo));
    const unknownKeys: string[] = [];
    const drafts = config.repos.flatMap(({ name }): OpportunityDraft[] => {
      if (monitored.has(name)) return [];
      const key = `${ID}:${name}`;
      const files = filesOf(name);
      const manifest = files && sentrySdkManifest(files);
      if (manifest === undefined) unknownKeys.push(key);
      if (!manifest) return [];
      return [
        {
          key,
          repo: name,
          title: `Turn ${name}'s Sentry errors into fixes`,
          detail: `${name} lists a Sentry SDK in ${manifest}, and no error monitor covers it. A monitor lets the worker pick up its unresolved errors.`,
          action: { kind: "open_docs" },
          requires: ["access to your Sentry organization"],
          docsPath: "/docs/code/sentry-integration",
        },
      ];
    });
    return { drafts, unknownKeys };
  },
};
