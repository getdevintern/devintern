/** What the latest verification found about the approved plan, and for which code it holds. */

export class PlanCheckResult {
  private found?: readonly string[];
  private checkedTree?: string;

  /**
   * Record a verification that compared the plan; the latest one wins.
   *
   * @param undeclared - Differences the agent had not declared
   * @param tree - Tree hash of the commit it looked at; without one, a clean
   *   result is not credited to verification
   */
  set(undeclared: readonly string[], tree: string | undefined): void {
    this.found = undeclared;
    this.checkedTree = tree;
  }

  /** Forget the result: a later pass replaced it with a list of its own. */
  clear(): void {
    this.found = undefined;
  }

  /**
   * The code is about to change, or did: a verification that found no undeclared
   * deviation no longer describes it. Deviations it did find stay known.
   */
  expireClean(): void {
    if (this.found?.length === 0) this.found = undefined;
  }

  /**
   * Undeclared deviations; undefined without a comparison, once the code
   * changed after it found none, or once a later pass replaced them.
   */
  undeclared(): readonly string[] | undefined {
    return this.found;
  }

  /** Tree hash of the commit the verification looked at. */
  tree(): string | undefined {
    return this.checkedTree;
  }

  /**
   * The undeclared deviations of a commit with this tree. "Found nothing" holds
   * only for the code verification looked at: hook fixes, plugin steps, and a
   * rebase can change it later without recording a pass.
   */
  undeclaredAt(tree: string | undefined): readonly string[] | undefined {
    const checked = tree !== undefined && tree === this.checkedTree;
    return this.found?.length === 0 && !checked ? undefined : this.found;
  }
}
