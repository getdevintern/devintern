/**
 * Validation and refspec construction for branch names that reach git argv.
 *
 * Branch names often come from outside (a PR head ref, a configured base
 * branch, a recorded session branch). Passed bare to `git fetch`, a name is
 * resolved by git's DWIM rules (a tag of the same name can win) and a leading
 * `-` is parsed as an option. Callers validate first and fetch through
 * {@link remoteBranchRefspec} so the name can only ever mean a branch.
 */

// ASCII control characters (incl. DEL), space, and the characters git
// forbids anywhere in a ref name: ~ ^ : ? * [ \
// oxlint-disable-next-line no-control-regex -- control characters are exactly what git rejects
const FORBIDDEN_CHARS = /[\u0000- \u007f~^:?*[\\]/;

/**
 * Check `name` against the rules of `git check-ref-format --branch`.
 *
 * @param name - Candidate branch name (short form, without `refs/heads/`)
 * @returns A human-readable reason when the name is invalid, else undefined
 */
export function branchNameError(name: string): string | undefined {
  if (name.length === 0) return "branch name is empty";
  if (name.startsWith("-")) return `branch name '${name}' must not start with '-'`;
  if (name === "HEAD" || name === "@") return `'${name}' is not a valid branch name`;
  if (FORBIDDEN_CHARS.test(name)) {
    return `branch name '${name}' contains a space, control character, or one of ~ ^ : ? * [ \\`;
  }
  if (name.includes("..")) return `branch name '${name}' must not contain '..'`;
  if (name.includes("@{")) return `branch name '${name}' must not contain '@{'`;
  if (name.endsWith(".")) return `branch name '${name}' must not end with '.'`;
  const components = name.split("/");
  if (components.some((part) => part.length === 0)) {
    return `branch name '${name}' must not start or end with '/' or contain '//'`;
  }
  if (components.some((part) => part.startsWith(".") || part.endsWith(".lock"))) {
    return `branch name '${name}' has a component starting with '.' or ending with '.lock'`;
  }
  return undefined;
}

/**
 * Throw when `name` is not a valid branch name.
 *
 * @param name - Candidate branch name
 * @throws Error describing why the name was rejected
 */
export function assertValidBranchName(name: string): void {
  const error = branchNameError(name);
  if (error) throw new Error(`Invalid branch name: ${error}`);
}

/**
 * Forced refspec that fetches `refs/heads/<branch>` from origin into
 * `refs/remotes/origin/<branch>`, the same mapping as git's default
 * `+refs/heads/*:refs/remotes/origin/*`. Validates the name first.
 *
 * @param branch - Remote branch name (short form)
 */
export function remoteBranchRefspec(branch: string): string {
  assertValidBranchName(branch);
  return `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
}

/**
 * Refspec that pushes the local `refs/heads/<branch>` to the same ref on the
 * remote. Naming both sides keeps git's `push.default` and DWIM rules from
 * choosing a different destination.
 *
 * @param branch - Branch name (short form)
 */
export function branchPushRefspec(branch: string): string {
  return `refs/heads/${branch}:refs/heads/${branch}`;
}
