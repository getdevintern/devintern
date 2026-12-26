/** Datadog sites, and the Error Tracking search query of a monitor. */

/** Every Datadog site; the token is only ever sent to `https://api.<site>`. */
export const DATADOG_SITES = [
  "datadoghq.com",
  "us3.datadoghq.com",
  "us5.datadoghq.com",
  "datadoghq.eu",
  "ap1.datadoghq.com",
  "ap2.datadoghq.com",
  "uk1.datadoghq.com",
  "ddog-gov.com",
  "us2.ddog-gov.com",
] as const;

export type DatadogSite = (typeof DATADOG_SITES)[number];

export const DEFAULT_DATADOG_SITE: DatadogSite = "datadoghq.com";

export function isDatadogSite(value: string): value is DatadogSite {
  return (DATADOG_SITES as readonly string[]).includes(value);
}

/**
 * Whether quotes and parentheses close where they opened, so the text stays
 * one unit inside parentheses. Datadog does not document if `\"` ends a quoted
 * phrase, so {@link datadogQueryProblem} checks both readings.
 */
function isBalanced(query: string, escapesInQuotes: boolean): boolean {
  let depth = 0;
  let inQuotes = false;
  for (let index = 0; index < query.length; index++) {
    const char = query[index];
    if (char === "\\" && (!inQuotes || escapesInQuotes)) {
      // A trailing backslash would escape the closing parenthesis added around the query.
      if (index === query.length - 1) return false;
      index++;
    } else if (char === '"') inQuotes = !inQuotes;
    else if (inQuotes) continue;
    else if (char === "(") depth++;
    else if (char === ")" && --depth < 0) return false;
  }
  return depth === 0 && !inQuotes;
}

/** Why a monitor's extra `query` cannot be combined with the service filter, if it cannot. */
export function datadogQueryProblem(query: string): string | undefined {
  return isBalanced(query, true) && isBalanced(query, false)
    ? undefined
    : "has unbalanced quotes or parentheses";
}

/** Why a value cannot be a Datadog service name, if it cannot. Tags never hold these characters. */
export function datadogServiceProblem(service: string): string | undefined {
  return /["\\\p{Cc}]/u.test(service)
    ? "must not contain quotes, backslashes, or control characters"
    : undefined;
}

/**
 * Search query for one service. The extra terms are parenthesized, so an `OR`
 * in them cannot reach other services.
 *
 * @throws {Error} when either part could break out of its place in the query
 */
export function buildDatadogQuery(service: string, extra?: string): string {
  const serviceProblem = datadogServiceProblem(service);
  if (serviceProblem) throw new Error(`Datadog service ${serviceProblem}.`);
  const terms = extra?.trim();
  if (!terms) return `service:"${service}"`;
  const queryProblem = datadogQueryProblem(terms);
  if (queryProblem) throw new Error(`Datadog query ${queryProblem}.`);
  return `service:"${service}" (${terms})`;
}
