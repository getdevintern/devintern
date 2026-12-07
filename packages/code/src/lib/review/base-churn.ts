import { Utils } from "../utils";

/** Current SHA of `origin/<baseRef>` in `workDir`, or null when unreadable. */
export async function readBaseTip(workDir: string, baseRef: string): Promise<string | null> {
  const rev = await Utils.executeGitCommand(["rev-parse", `origin/${baseRef}`], { cwd: workDir });
  return rev.success && rev.output.trim() ? rev.output.trim() : null;
}

export type BaseChurnDecision =
  | { action: "retry" }
  | { action: "fail"; failureKind: "landed-but-unconfirmed" | "base-churn"; message: string };

/**
 * After a pushed merge the provider still reports conflicts. Re-fetch the base:
 * a moved tip means the merge was against a stale base, so another round can
 * fix it (up to `maxRounds` merges in total). An unchanged tip would only
 * repeat the same resolution, so that fails as before.
 */
export async function decideBaseChurn(params: {
  workDir: string;
  baseRef: string;
  mergedBaseSha: string | null;
  round: number;
  maxRounds: number;
  verbose: boolean;
  dirtyMessage: string;
}): Promise<BaseChurnDecision> {
  const unchanged: BaseChurnDecision = {
    action: "fail",
    failureKind: "landed-but-unconfirmed",
    message: params.dirtyMessage,
  };
  const fetched = await Utils.fetchRemoteBranch(params.baseRef, {
    cwd: params.workDir,
    verbose: params.verbose,
  });
  if (!fetched.success) return unchanged;
  const tip = await readBaseTip(params.workDir, params.baseRef);
  if (!tip || !params.mergedBaseSha || tip === params.mergedBaseSha) return unchanged;
  if (params.round >= params.maxRounds) {
    return {
      action: "fail",
      failureKind: "base-churn",
      message: `${params.baseRef} kept advancing: still conflicting after ${params.round} merge round${params.round === 1 ? "" : "s"}; it will be retried automatically or re-run resolve-conflicts`,
    };
  }
  console.log(
    `🔁 ${params.baseRef} advanced (${params.mergedBaseSha.slice(0, 7)} → ${tip.slice(0, 7)}) while the provider still reports conflicts; merging the new tip (round ${params.round + 1}/${params.maxRounds})`,
  );
  return { action: "retry" };
}
