/** Run artifacts published next to a pull request. Every failure here is advisory. */

import { buildArtifactComment } from "../artifacts/publication";
import { RunArtifactRegistry } from "../artifacts/registry";
import { uploadSelectedArtifacts } from "../artifacts/upload";
import type { PRResult } from "../code-host/shared";
import { isConfidentialTask } from "../task/confidential";
import type { DeliveryState } from "./run-harness-finalize";

/** Prepare optional evidence without coupling its failures to PR creation. */
export async function prepareArtifactPublication(
  state: DeliveryState,
): Promise<ReturnType<typeof buildArtifactComment>> {
  // Evidence (summaries, review output) quotes the ticket.
  if (isConfidentialTask(state.context.task)) return undefined;
  try {
    const failures = new Map<string, string>();
    const urls =
      state.artifacts instanceof RunArtifactRegistry
        ? await uploadSelectedArtifacts(
            state.artifacts,
            state.context.artifactPolicy,
            state.context.artifactUploader,
            failures,
          )
        : new Map<string, string>();
    return buildArtifactComment(state.artifacts, state.context.artifactPolicy, urls, failures);
  } catch (error) {
    console.warn(`⚠️ Artifact publication preparation failed: ${(error as Error).message}`);
    if (state.artifacts instanceof RunArtifactRegistry) {
      state.artifacts.recordPublication(
        state.artifacts.list().map((artifact) => artifact.id),
        { status: "failed", message: "Artifact publication preparation failed" },
      );
    }
  }
  return undefined;
}

/** Record how publishing the prepared artifacts ended; no result means it did not complete. */
export function recordArtifactPublication(
  state: DeliveryState,
  comment: ReturnType<typeof buildArtifactComment>,
  publication: PRResult["artifactPublication"],
): void {
  if (!comment || !(state.artifacts instanceof RunArtifactRegistry)) return;
  state.artifacts.recordPublication(
    comment.ids,
    publication ?? {
      status: "failed",
      message: "Pull request or artifact publication did not complete",
    },
  );
}
