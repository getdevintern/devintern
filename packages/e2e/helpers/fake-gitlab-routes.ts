/** Which project a request to the fake GitLab forge addresses. */

export const FAKE_GITLAB_PROJECT_PATH = "fixture/repo";

/** Id served for every decoy project; never the fixture project's. */
export const DECOY_PROJECT_ID = 2;

const PROJECTS_ROUTE = "/api/v4/projects/";

/**
 * Split `/api/v4/projects/<id-or-path>/...` for the fixture project: its id or
 * URL-encoded path. A partly encoded or truncated path matches nothing. The
 * unencoded form is accepted for the default two-segment project only, so a
 * test with its own path notices a client that stops encoding it.
 */
export function routeProject(
  pathname: string,
  projectPath: string,
  projectId: number,
): { rest: string } | null {
  if (!pathname.startsWith(PROJECTS_ROUTE)) return null;
  const remainder = pathname.slice(PROJECTS_ROUTE.length);
  const prefixes = [String(projectId), encodeURIComponent(projectPath)];
  if (projectPath === FAKE_GITLAB_PROJECT_PATH) prefixes.push(projectPath);
  for (const prefix of prefixes) {
    if (remainder === prefix) return { rest: "" };
    if (remainder.startsWith(`${prefix}/`)) {
      return { rest: remainder.slice(prefix.length) };
    }
  }
  return null;
}

/** The decoy project `pathname` addresses, by id or encoded path. */
export function decoyProject(pathname: string, decoys: string[] = []): string | undefined {
  if (!pathname.startsWith(PROJECTS_ROUTE)) return undefined;
  const segment = pathname.slice(PROJECTS_ROUTE.length).split("/")[0];
  if (segment === String(DECOY_PROJECT_ID)) return decoys[0];
  return decoys.find((path) => segment === encodeURIComponent(path));
}
