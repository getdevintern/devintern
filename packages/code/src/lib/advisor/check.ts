/** What a check is, and the small helpers the checks share. */

import type { AdvisorData, AdvisorRun } from "./data";
import { MAX_EVIDENCE } from "./types";
import type { AdvisorEvidence, AdvisorFinding, FindingDraft } from "./types";

/** A subject with too little data to judge, while the check could judge others. */
export interface UnjudgedSubject {
  /** Key its finding would have. */
  key: string;
  reason: string;
}

/** Findings, or why there was too little data to judge anything. */
export type CheckResult =
  | { findings: FindingDraft[]; unjudged?: UnjudgedSubject[] }
  | { skipped: string };

export interface AdvisorCheck {
  id: string;
  /**
   * What a person can do about a finding. Never suggests loosening sandboxing,
   * secret handling, dashboard access, review, or merge protection.
   */
  nextStep: (finding: AdvisorFinding) => string;
  run: (data: AdvisorData) => CheckResult;
  /**
   * Runs in `data` the check judges a finding by, before any threshold. Shown
   * for a finding marked as fixed that still has too few later runs.
   */
  countRuns: (data: AdvisorData, subject: string) => number;
}

/** The subject part of a finding key. */
export function findingSubject(finding: Pick<AdvisorFinding, "key" | "check">): string {
  return finding.key.slice(finding.check.length + 1);
}

/** `8 of 20 runs needed`. */
export function sampleNeeded(count: number, needed: number, noun = "runs"): string {
  return `${count} of ${needed} ${noun} needed`;
}

/** Newest runs first, capped. */
export function runEvidence(runs: readonly AdvisorRun[]): AdvisorEvidence[] {
  return [...runs]
    .sort((a, b) => b.id - a.id)
    .slice(0, MAX_EVIDENCE)
    .map((run) => ({ runId: run.id }));
}

/** A share as reported: three decimals. */
export function share(count: number, total: number): number {
  return Math.round((count / total) * 1000) / 1000;
}
