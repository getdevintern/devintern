import { useState } from "react";
import { ChevronRight } from "lucide-react";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { TaskOptionsResponse } from "@/lib/api-create-task";
import { cn } from "@/lib/utils";

/** Dependency mode choice; `""` keeps `[defaults].dependency_mode`. */
export type DraftDependencyMode = "" | "stacked" | "merged";

/** The "New task" fields under "Advanced options" (`worker add` parity). */
export interface AdvancedTaskFields {
  /** Harness to pin the run to; unset keeps the workspace agent chain. */
  harness?: string;
  /** Model name or identifier; unset keeps the harness default. */
  model?: string;
  /** Reasoning effort; unset keeps the harness default. */
  effort?: string;
  /** Ad-hoc task keys this task waits on, separated by commas or spaces. */
  after?: string;
  dependencyMode?: DraftDependencyMode;
}

/** Task keys typed into the "Depends on" field. */
export function parseAfterKeys(after: string | undefined): string[] {
  return [
    ...new Set(
      (after ?? "")
        .split(/[\s,]+/)
        .map((key) => key.trim())
        .filter(Boolean),
    ),
  ];
}

/** Whether any advanced option differs from its default. */
export function hasAdvancedOptions(draft: AdvancedTaskFields): boolean {
  return Boolean(
    draft.harness ||
    draft.model?.trim() ||
    draft.effort ||
    parseAfterKeys(draft.after).length > 0 ||
    draft.dependencyMode,
  );
}

/** Radix Select cannot hold an empty value; this stands for "keep the default". */
const DEFAULT_CHOICE = "__default";

const selectTriggerClass = "w-full data-[size=sm]:h-10 sm:max-w-xs sm:data-[size=sm]:h-8";

/** Collapsible harness/model/effort and dependency options (`worker add` parity). */
export function AdvancedTaskOptions<T extends AdvancedTaskFields>({
  draft,
  onDraftChange,
  submitting,
  taskOptions,
}: {
  draft: T;
  onDraftChange: (next: T) => void;
  submitting: boolean;
  taskOptions: TaskOptionsResponse | null;
}) {
  const [open, setOpen] = useState(() => hasAdvancedOptions(draft));
  const harnesses = taskOptions?.harnesses ?? [];
  const selected = harnesses.find((harness) => harness.name === draft.harness);
  const efforts = taskOptions?.efforts ?? ["low", "medium", "high"];
  const effortUnsupported = selected !== undefined && !selected.supportsEffort && !!draft.effort;
  const defaultLabel = taskOptions
    ? `Workspace default (${taskOptions.defaultHarness})`
    : "Workspace default";

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        type="button"
        className="flex items-center gap-1.5 text-[0.8125rem] font-medium"
      >
        <ChevronRight
          className={cn("size-4 transition-transform", open && "rotate-90")}
          aria-hidden="true"
        />
        Advanced options
        {!open && hasAdvancedOptions(draft) ? (
          <span className="font-normal text-muted-foreground">(set)</span>
        ) : null}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <FieldGroup className="mt-3 gap-4 border-l border-border pl-4">
          <Field data-disabled={submitting || undefined}>
            <FieldLabel htmlFor="new-task-harness">Agent harness</FieldLabel>
            <Select
              value={draft.harness || DEFAULT_CHOICE}
              onValueChange={(value) =>
                onDraftChange({ ...draft, harness: value === DEFAULT_CHOICE ? undefined : value })
              }
              disabled={submitting}
            >
              <SelectTrigger id="new-task-harness" size="sm" className={selectTriggerClass}>
                <SelectValue>{selected?.displayName ?? draft.harness ?? defaultLabel}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value={DEFAULT_CHOICE}>{defaultLabel}</SelectItem>
                  {harnesses.map((harness) => (
                    <SelectItem key={harness.name} value={harness.name}>
                      {harness.displayName}
                      {harness.installed ? "" : " (not found on this machine)"}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <FieldDescription>
              {draft.harness
                ? "The task runs only on this harness and does not fail over to the others in AGENT_HARNESS."
                : "Uses the workspace AGENT_HARNESS chain, with failover."}
            </FieldDescription>
          </Field>

          <Field data-disabled={submitting || undefined}>
            <FieldLabel htmlFor="new-task-model">Model</FieldLabel>
            <Input
              id="new-task-model"
              className="h-10 sm:h-8 sm:max-w-xs"
              value={draft.model ?? ""}
              onChange={(event) => onDraftChange({ ...draft, model: event.target.value })}
              placeholder="Harness default"
              autoComplete="off"
              spellCheck={false}
              disabled={submitting}
            />
            <FieldDescription>
              Passed to the harness as written, such as <code>sonnet</code> or <code>gpt-5.2</code>.{" "}
              {draft.harness ? "" : "Without a harness, it applies to the primary harness only."}
            </FieldDescription>
          </Field>

          <Field data-disabled={submitting || undefined}>
            <FieldLabel htmlFor="new-task-effort">Reasoning effort</FieldLabel>
            <Select
              value={draft.effort || DEFAULT_CHOICE}
              onValueChange={(value) =>
                onDraftChange({ ...draft, effort: value === DEFAULT_CHOICE ? undefined : value })
              }
              disabled={submitting}
            >
              <SelectTrigger id="new-task-effort" size="sm" className={selectTriggerClass}>
                <SelectValue>{draft.effort || "Harness default"}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value={DEFAULT_CHOICE}>Harness default</SelectItem>
                  {efforts.map((effort) => (
                    <SelectItem key={effort} value={effort}>
                      {effort}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            {effortUnsupported ? (
              <FieldDescription>
                {selected?.displayName} does not support effort; the run ignores it.
              </FieldDescription>
            ) : null}
          </Field>

          <DependencyOptions draft={draft} onDraftChange={onDraftChange} submitting={submitting} />
        </FieldGroup>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** "Depends on" keys and the dependency mode (`--after`, `--stack`, `--wait-merge`). */
function DependencyOptions<T extends AdvancedTaskFields>({
  draft,
  onDraftChange,
  submitting,
}: {
  draft: T;
  onDraftChange: (next: T) => void;
  submitting: boolean;
}) {
  const afterKeys = parseAfterKeys(draft.after);
  return (
    <>
      <Field data-disabled={submitting || undefined}>
        <FieldLabel htmlFor="new-task-after">Depends on</FieldLabel>
        <Input
          id="new-task-after"
          className="h-10 font-mono sm:h-8 sm:max-w-xs"
          value={draft.after ?? ""}
          onChange={(event) => onDraftChange({ ...draft, after: event.target.value })}
          placeholder="local-fix-login"
          autoComplete="off"
          spellCheck={false}
          disabled={submitting}
        />
        <FieldDescription>
          Ad-hoc task keys from any repository in the workspace, separated by commas. The task
          starts after they finish, like <code>worker add --after</code>; a task in another
          repository is waited on until its PR merges.
        </FieldDescription>
      </Field>

      {afterKeys.length > 0 ? (
        <Field data-disabled={submitting || undefined}>
          <FieldLabel htmlFor="new-task-dependency-mode">Dependency mode</FieldLabel>
          <Select
            value={draft.dependencyMode || DEFAULT_CHOICE}
            onValueChange={(value) =>
              onDraftChange({
                ...draft,
                dependencyMode: value === DEFAULT_CHOICE ? "" : (value as DraftDependencyMode),
              })
            }
            disabled={submitting}
          >
            <SelectTrigger id="new-task-dependency-mode" size="sm" className={selectTriggerClass}>
              <SelectValue>
                {draft.dependencyMode === "stacked"
                  ? "Stack on the unmerged branch"
                  : draft.dependencyMode === "merged"
                    ? "Wait until merged"
                    : "Workspace default"}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value={DEFAULT_CHOICE}>Workspace default</SelectItem>
                <SelectItem value="stacked">Stack on the unmerged branch</SelectItem>
                <SelectItem value="merged">Wait until merged</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
      ) : null}
    </>
  );
}
