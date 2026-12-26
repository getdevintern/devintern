import { Badge } from "@/components/ui/badge";
import type { RunRecord } from "@/lib/api";

/** Marks an automation trial, whose result was never published. Renders nothing for other runs. */
export function TrialBadge({ run }: { run: Pick<RunRecord, "trial"> }) {
  if (!run.trial) return null;
  return (
    <Badge variant="info" title="Trial run: nothing was pushed and no pull request was opened">
      Trial
    </Badge>
  );
}
