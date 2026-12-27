/** `feature:pr-limit`: pull requests of the worker pile up in a repository without a limit. */

import { parseAgentPrRows } from "../../state/agent-pr-row";
import { isPrOfTarget, openPrScope } from "../../workspace/open-pr-target";
import { configChangeAction, PR_LIMIT_ID, SUGGESTED_OPEN_PRS } from "../config-change";
import { ADVISOR_WINDOW_DAYS, DAY_MS } from "../data";
import type { OpportunityDraft } from "../types";
import type { OpportunityCheck } from "./check";

/** Open pull requests of the worker in one repository. */
export const MIN_OPEN = SUGGESTED_OPEN_PRS;
/** How many percent more must be opened than closed: a busy repository that keeps up is healthy. */
const MIN_GROWTH_PERCENT = 10;

/** In whole numbers: `100 * 1.1` is more than 110. */
const pilesUp = (opened: number, closed: number) =>
  opened > closed && opened * 100 >= closed * (100 + MIN_GROWTH_PERCENT);

export const prLimit: OpportunityCheck = {
  id: PR_LIMIT_ID,
  run: ({ workspace: { config, workspaceDir }, history, now }) => {
    if (!history || config.defaults.maxOpenPrs !== undefined) return { drafts: [] };
    history.data.requireColumns("agent_prs", ["provider", "state", "created_at", "updated_at"]);
    const since = now - ADVISOR_WINDOW_DAYS * DAY_MS;
    const recent = parseAgentPrRows(
      history.db
        .query("SELECT * FROM agent_prs WHERE state = 'open' OR updated_at >= ?")
        .all(since),
    );
    const drafts = config.repos.flatMap((repo): OpportunityDraft[] => {
      // Set to 0 it means "no limit", which someone decided.
      if (repo.maxOpenPrs !== undefined) return [];
      const scope = openPrScope(config, repo, workspaceDir);
      // The worker cannot count there, so a limit would not be enforced.
      if (!("target" in scope)) return [];
      const prs = recent.filter((pr) => isPrOfTarget(pr, scope.target));
      const open = prs.filter((pr) => pr.state === "open").length;
      const opened = prs.filter((pr) => pr.createdAt >= since).length;
      const closed = prs.filter(
        (pr) => pr.state === "closed" && (pr.mergedAt ?? pr.updatedAt) >= since,
      ).length;
      if (open < MIN_OPEN || !pilesUp(opened, closed)) return [];
      const key = `${PR_LIMIT_ID}:${repo.name}`;
      return [
        {
          key,
          repo: repo.name,
          title: `Limit DevIntern's open pull requests in ${repo.name}`,
          detail:
            `${repo.name} has ${open} open pull requests from DevIntern. In the last ${ADVISOR_WINDOW_DAYS} days ${opened} were opened and ${closed} merged or closed. ` +
            `With a limit of ${SUGGESTED_OPEN_PRS}, new work there pauses while ${SUGGESTED_OPEN_PRS} or more are open, so it would pause now until reviews catch up.`,
          action: configChangeAction(key, [repo.name]),
          docsPath: "/docs/code/workspaces#open-pull-request-limit",
        },
      ];
    });
    return { drafts };
  },
};
