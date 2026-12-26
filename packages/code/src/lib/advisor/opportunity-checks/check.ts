/** What an opportunity check is: the counterpart of a pack's signals for everything but packs. */

import type { Database } from "bun:sqlite";

import type { RepoConfig } from "../../workspace/config-types";
import type { CheckoutFiles } from "../checkout-files";
import type { AdvisorData } from "../data";
import type { HostActivity } from "../host-activity";
import type { PackWorkspace } from "../pack-opportunities";
import type { OpportunityDraft } from "../types";

export interface OpportunityContext {
  workspace: PackWorkspace;
  /** The files of a repository's checkout; undefined when the worker has none. */
  filesOf: (repo: string) => CheckoutFiles | undefined;
  /** What the last lookup of a repository's code host stored; undefined without a recent one. */
  hostOf: (repo: RepoConfig) => HostActivity | undefined;
  /** Recorded history; undefined before the worker's first start. */
  history?: { db: Database; data: AdvisorData };
  now: number;
  /** Repositories with a pack to suggest that nobody dismissed. */
  reposWithPack: ReadonlySet<string>;
}

export interface OpportunityCheck {
  /** Its opportunities have the key `<id>:<subject>`, or `<id>` when there can only be one. */
  id: string;
  /**
   * What it suggests, the strongest first. Missing history suggests nothing.
   *
   * @throws When it cannot tell; its stored opportunities then keep their state
   */
  run: (context: OpportunityContext) => OpportunityDraft[];
}
