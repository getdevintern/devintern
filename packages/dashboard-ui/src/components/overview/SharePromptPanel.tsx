import { useEffect, useMemo, useRef, useState } from "react";
import { Share2, X } from "lucide-react";

import {
  localStorageOrUndefined,
  readWorkingHours,
  ShareCardDialog,
} from "@/components/ShareCardDialog";
import { Button } from "@/components/ui/button";
import type { StatsResponse } from "@/lib/api";
import {
  agentTimeCardContent,
  agentTimeSplit,
  formatCardHours,
  plural,
  shippedCardContent,
  shippedSummary,
} from "@/lib/share-card";
import { CARD_HEIGHT, CARD_WIDTH, drawShareCard, loadCardFonts } from "@/lib/share-card-render";
import {
  dismissSharePrompt,
  pickSharePrompt,
  readPromptState,
  savePromptState,
  sharePromptCandidates,
} from "@/lib/share-prompts";
import type { SharePrompt } from "@/lib/share-prompts";

type Stats = NonNullable<StatsResponse["stats"]>;

/** Privacy line shown wherever the user decides to share. */
export const SHARE_PRIVACY_NOTE = "Totals only. Nothing is uploaded.";

/**
 * Overview slot that nudges the user to share: a milestone, best week, or
 * offline-week prompt when one is new, otherwise the "Your week" card. Shows
 * a thumbnail of the actual card. Renders nothing until both stats responses
 * have loaded, so a lower-priority prompt never flashes first.
 */
export function SharePromptPanel({
  week,
  allTime,
  now,
  storage = localStorageOrUndefined(),
}: {
  /** `/api/stats?window=7d` in the viewer's timezone; null while loading. */
  week: StatsResponse | null;
  /** `/api/stats?window=all` in the viewer's timezone; null while loading. */
  allTime: StatsResponse | null;
  now: number;
  storage?: Storage;
}) {
  const [state, setState] = useState(() => readPromptState(storage));
  const [open, setOpen] = useState(false);
  const workingHours = useMemo(() => readWorkingHours(storage), [storage]);
  const ready = week !== null && allTime !== null;
  const candidates = useMemo(
    () =>
      ready
        ? sharePromptCandidates({
            week: week.stats,
            allTime: allTime.stats,
            workingHours,
            now,
          })
        : [],
    [ready, week, allTime, workingHours, now],
  );
  const pick = useMemo(() => pickSharePrompt(candidates, state, now), [candidates, state, now]);

  // Remember the prompt as shown, so it fires once and stays for the week.
  useEffect(() => {
    if (pick.state === state) return;
    savePromptState(storage, pick.state);
    setState(pick.state);
  }, [pick.state, state, storage]);

  const prompt = pick.prompt;
  const stats = prompt ? (prompt.window === "all" ? allTime?.stats : week?.stats) : null;
  if (!prompt || !stats) return null;

  const dismiss = () => {
    const next = dismissSharePrompt(state, now);
    savePromptState(storage, next);
    setState(next);
  };

  const title = prompt.kind === "weekly" ? "Your week" : prompt.message;
  return (
    <section
      aria-label={prompt.kind === "weekly" ? "Your week" : "Share a milestone"}
      data-prompt={prompt.kind}
      className="min-w-0 rounded-lg border border-border bg-card p-3"
    >
      <div className="flex min-w-0 items-start gap-3">
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open the share card"
          className="w-32 shrink-0 cursor-pointer overflow-hidden rounded-md border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring/40 sm:w-36"
        >
          <CardThumbnail prompt={prompt} stats={stats} storage={storage} />
        </button>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex items-start justify-between gap-2">
            <p className="text-sm font-medium text-foreground">{title}</p>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Dismiss until next week"
              title="Dismiss until next week"
              onClick={dismiss}
              className="-mt-0.5 -mr-1"
            >
              <X aria-hidden="true" />
            </Button>
          </div>
          {prompt.kind === "weekly" ? (
            <p className="text-xs text-muted-foreground">{weeklyLine(stats, storage)}</p>
          ) : null}
          <p className="text-xs text-subtle-foreground">{SHARE_PRIVACY_NOTE}</p>
          <div>
            <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
              <Share2 data-icon="inline-start" />
              Share
            </Button>
          </div>
        </div>
      </div>
      <ShareCardDialog
        open={open}
        onOpenChange={setOpen}
        window={prompt.window}
        initialKind={prompt.card}
      />
    </section>
  );
}

/** "12 PRs merged · 23h agent time", leaving out a zero part. */
function weeklyLine(stats: Stats, storage: Storage | undefined): string {
  const summary = shippedSummary(stats);
  const parts: string[] = [];
  if (summary.mergedPrs > 0) parts.push(`${plural(summary.mergedPrs, "PR")} merged`);
  if (stats.activity) {
    const split = agentTimeSplit(stats.activity, readWorkingHours(storage));
    if (split.totalMs > 0) parts.push(`${formatCardHours(split.totalMs)} agent time`);
  }
  return `${parts.join(" · ")} in the last 7 days.`;
}

/** The real card, drawn at full size and scaled down by CSS. */
function CardThumbnail({
  prompt,
  stats,
  storage,
}: {
  prompt: SharePrompt;
  stats: Stats;
  storage: Storage | undefined;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [fontsReady, setFontsReady] = useState(false);

  useEffect(() => {
    let live = true;
    void loadCardFonts().then(() => {
      if (live) setFontsReady(true);
    });
    return () => {
      live = false;
    };
  }, []);

  const scene = useMemo(() => {
    const workingHours = readWorkingHours(storage);
    const summary = shippedSummary(stats);
    const split = stats.activity ? agentTimeSplit(stats.activity, workingHours) : null;
    const options = { window: prompt.window, showBreakdown: true, showAgentTime: true };
    const content =
      prompt.card === "agent-time" && split && split.totalMs > 0
        ? agentTimeCardContent(split, summary, options)
        : shippedCardContent(summary, split, options);
    return { content, summary, split, workingHours };
  }, [prompt.card, prompt.window, stats, storage]);

  useEffect(() => {
    const ctx = canvasRef.current?.getContext("2d");
    if (ctx) drawShareCard(ctx, scene);
  }, [scene, fontsReady]);

  return (
    <canvas
      ref={canvasRef}
      width={CARD_WIDTH}
      height={CARD_HEIGHT}
      data-slot="share-card-thumbnail"
      aria-hidden="true"
      className="block aspect-[1200/630] w-full"
    />
  );
}
