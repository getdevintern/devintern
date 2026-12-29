import { useState } from "react";
import type { ReactNode } from "react";
import { ExternalLink } from "lucide-react";

import { Setting } from "@/components/workspace/WorkspaceSections";
import type {
  WorkspaceAutoMergeRulesView,
  WorkspaceAutoMergeView,
  WorkspaceRepoAutoMergeView,
} from "@/lib/api-workspace";

export const AUTO_MERGE_DOCS_URL =
  "https://devintern.com/docs/code/pr-follow-up#auto-merging-safe-prs";

/** Paths shown before a list collapses behind a button. */
const PATH_LIMIT = 8;

const POLICY_LABELS: Record<WorkspaceAutoMergeRulesView["policy"], string> = {
  strict: "Strict",
  standard: "Standard",
  relaxed: "Relaxed",
  custom: "Custom",
};

const METHOD_LABELS: Record<WorkspaceAutoMergeView["method"], string> = {
  squash: "Squash",
  merge: "Merge commit",
  rebase: "Rebase",
};

function GuideLink() {
  return (
    <a href={AUTO_MERGE_DOCS_URL} target="_blank" rel="noreferrer" className="ref-link">
      Auto-merge guide <ExternalLink className="size-3" aria-hidden="true" />
    </a>
  );
}

interface PathEntry {
  path: string;
  builtIn?: boolean;
}

function PathList({ entries, label }: { entries: PathEntry[]; label: string }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? entries : entries.slice(0, PATH_LIMIT);
  return (
    <>
      <ul className="ws-paths" aria-label={label}>
        {shown.map(({ path, builtIn }) => (
          <li key={path} className="ws-path">
            <code>{path}</code>
            {builtIn ? <span className="ws-path-note">built in</span> : null}
          </li>
        ))}
      </ul>
      {entries.length > PATH_LIMIT ? (
        <button
          type="button"
          className="ws-key ws-key-more mt-1.5"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
        >
          {expanded ? "Show fewer" : `Show ${entries.length - PATH_LIMIT} more`}
        </button>
      ) : null}
    </>
  );
}

function Rule({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div className="ws-rule">
      <dt>
        <span className="font-medium text-foreground">{title}</span>
        {hint ? <span className="block text-xs text-subtle-foreground">{hint}</span> : null}
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

function None({ children }: { children: ReactNode }) {
  return <span className="text-subtle-foreground">{children}</span>;
}

/** The four answers, strictest first: what waits, what merges, what the agent decides. */
function PathRules({
  rules,
  builtinDenyPaths,
  review,
  scope,
}: {
  rules: WorkspaceAutoMergeRulesView;
  builtinDenyPaths: string[];
  review: boolean;
  /** Prefix that keeps list names unique across repositories. */
  scope: string;
}) {
  const deny: PathEntry[] = [
    ...builtinDenyPaths.map((path) => ({ path, builtIn: true })),
    ...rules.denyPaths.filter((path) => !builtinDenyPaths.includes(path)).map((path) => ({ path })),
  ];
  const plain = (paths: string[]) => paths.map((path) => ({ path }));
  return (
    <dl className="ws-rules">
      <Rule title="Always left for a person" hint="One matching file holds the whole pull request.">
        <PathList entries={deny} label={`${scope}: always left for a person`} />
      </Rule>
      <Rule
        title="Merges without an agent review"
        hint="Only when every changed file matches, and none is listed above or below."
      >
        {rules.safePaths.length > 0 ? (
          <PathList
            entries={plain(rules.safePaths)}
            label={`${scope}: merges without an agent review`}
          />
        ) : (
          <None>No safe paths</None>
        )}
      </Rule>
      <Rule
        title={review ? "Always reviewed by the agent" : "Also left for a person"}
        hint={
          review
            ? "Reviewed even when a safe path also matches."
            : "Review paths: they need the agent review, which is off."
        }
      >
        {rules.reviewPaths.length > 0 ? (
          <PathList
            entries={plain(rules.reviewPaths)}
            label={`${scope}: ${review ? "always reviewed by the agent" : "also left for a person"}`}
          />
        ) : (
          <None>No review paths</None>
        )}
      </Rule>
      <Rule title="Everything else">
        {review
          ? "Reviewed by the agent, and merged only if it finds the change safe."
          : "Left for a person: the agent review is off."}
      </Rule>
    </dl>
  );
}

/** Settings that can differ per repository. */
function ReviewFacts({ rules, review }: { rules: WorkspaceAutoMergeRulesView; review: boolean }) {
  return (
    <>
      {review ? (
        <>
          <Setting label="Review policy">{POLICY_LABELS[rules.policy]}</Setting>
          <Setting label="Review instructions">
            {rules.hasReviewInstructions ? "Set" : <None>None</None>}
          </Setting>
          {rules.hasRules ? (
            <Setting label="Custom rules">
              Set
              {rules.rulesFile ? (
                <code className="block font-mono text-xs">{rules.rulesFile}</code>
              ) : null}
            </Setting>
          ) : null}
        </>
      ) : null}
      <Setting
        label="Require a passing CI check"
        hint={rules.requireChecks ? undefined : "Failing or pending checks still block"}
      >
        {rules.requireChecks ? "On" : <None>Off</None>}
      </Setting>
    </>
  );
}

function RepoRules({
  repo,
  autoMerge,
}: {
  repo: WorkspaceRepoAutoMergeView;
  autoMerge: WorkspaceAutoMergeView;
}) {
  return (
    <div className="ws-rule-card">
      <div className="ws-rule-head">
        <h4 className="font-medium text-foreground">{repo.name}</h4>
        <span className="text-xs text-subtle-foreground">
          Sets its own {[...new Set(repo.overrides)].join(", ")}
        </span>
      </div>
      <PathRules
        rules={repo}
        builtinDenyPaths={autoMerge.builtinDenyPaths}
        review={autoMerge.review}
        scope={repo.name}
      />
      <dl className="ws-facts">
        <ReviewFacts rules={repo} review={autoMerge.review} />
      </dl>
    </div>
  );
}

function LabelName({ label }: { label: string }) {
  return label ? <span className="ws-label ws-label-wrap">{label}</span> : <None>No label</None>;
}

export function AutoMergeSettingsView({ autoMerge }: { autoMerge: WorkspaceAutoMergeView }) {
  if (!autoMerge.enabled || autoMerge.automationsOnly) {
    return (
      <p className="text-[0.8125rem] text-muted-foreground">
        {autoMerge.enabled
          ? "Auto-merge is off while the worker runs in automations-only mode."
          : "Auto-merge is off: pull requests wait for a person to merge them."}{" "}
        <GuideLink />
      </p>
    );
  }
  return (
    <div className="space-y-4">
      <p className="text-[0.8125rem] text-muted-foreground">
        Auto-merge is <strong className="font-semibold text-foreground">on</strong>. A pull request
        must also be ready: not a draft, no conflicts, no failing or pending checks. <GuideLink />
      </p>
      <div className="ws-rule-card">
        <PathRules
          rules={autoMerge}
          builtinDenyPaths={autoMerge.builtinDenyPaths}
          review={autoMerge.review}
          scope="Workspace"
        />
        <dl className="ws-facts">
          <Setting label="Merge method">{METHOD_LABELS[autoMerge.method]}</Setting>
          <Setting label="Agent review">{autoMerge.review ? "On" : <None>Off</None>}</Setting>
          <ReviewFacts rules={autoMerge} review={autoMerge.review} />
          <Setting label="Label when left open">
            <LabelName label={autoMerge.reviewLabel} />
          </Setting>
          <Setting label="Label when merged">
            <LabelName label={autoMerge.mergedLabel} />
          </Setting>
          {autoMerge.review ? (
            <Setting label="Review again after new commits">
              {autoMerge.recheckOnPush ? "On" : <None>Off</None>}
            </Setting>
          ) : null}
        </dl>
      </div>
      {autoMerge.repos.length > 0 ? (
        <div className="space-y-3">
          <h3 className="text-[0.8125rem] font-semibold">Repositories with their own rules</h3>
          {autoMerge.repos.map((repo) => (
            <RepoRules key={repo.name} repo={repo} autoMerge={autoMerge} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
