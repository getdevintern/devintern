// Parses `[[routing.rules]]` and checks each team's repo/routing combination.
import type { RepoConfig, RoutingRule, TeamConfig } from "./config-types";
import { asTable, asTableArray, readString, readStringList } from "./config-readers";

/** Parse and validate `[[routing.rules]]` entries. */
export function parseRoutingSection(
  document: Record<string, unknown>,
  ctx: { repoNames: Set<string>; teamNames: Set<string> },
  errors: string[],
): RoutingRule[] {
  const routingTable = asTable(document.routing, "[routing]", errors);
  const routing: RoutingRule[] = [];
  for (const [index, table] of asTableArray(
    routingTable.rules,
    "[[routing.rules]]",
    errors,
  ).entries()) {
    const label = `[[routing.rules]][${index}]`;
    const repo = readString(table, "repo", label, errors);
    if (!repo) {
      errors.push(`${label}.repo is required.`);
      continue;
    }
    if (!ctx.repoNames.has(repo)) {
      errors.push(`${label}.repo "${repo}" does not match any [[repos]] name.`);
    }
    const team = readString(table, "team", label, errors);
    if (team && !ctx.teamNames.has(team.toLowerCase())) {
      errors.push(
        ctx.teamNames.size > 0
          ? `${label}.team "${team}" does not match any [[teams]] name.`
          : `${label}.team "${team}" is set but no [[teams]] are configured.`,
      );
    }
    const rule: RoutingRule = {
      repo,
      team,
      project: readString(table, "project", label, errors),
      components: readStringList(table, "components", label, errors),
      labels: readStringList(table, "labels", label, errors),
    };
    if (!rule.project && rule.components.length === 0 && rule.labels.length === 0) {
      errors.push(`${label} must set at least one criterion (project, components, or labels).`);
    }
    routing.push(rule);
  }
  return routing;
}

/** Report team repo/routing combinations that are ambiguous or incomplete. */
export function validateTeamRouting(
  teams: TeamConfig[],
  repos: RepoConfig[],
  routing: RoutingRule[],
  errors: string[],
): void {
  for (const team of teams) {
    if (team.repo && routing.some((rule) => rule.team?.toLowerCase() === team.name.toLowerCase())) {
      errors.push(
        `[[teams]] "${team.name}" sets repo and cannot also have team-scoped routing rules. ` +
          "Remove repo when the team spans multiple repositories.",
      );
    }
    if (
      !team.repo &&
      repos.length > 1 &&
      !routing.some((rule) => !rule.team || rule.team.toLowerCase() === team.name.toLowerCase())
    ) {
      errors.push(
        `[[teams]] "${team.name}" spans a multi-repo workspace but has no applicable routing rules. ` +
          "Set repo for a fixed destination or add [[routing.rules]].",
      );
    }
  }
}
