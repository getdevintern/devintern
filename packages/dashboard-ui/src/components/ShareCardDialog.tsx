import { parseStatsResponse } from "@/lib/parsers/stats";
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download, Share, Share2 } from "lucide-react";

import { FilterGroup } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { usePoll } from "@/lib/api";
import { browserTimeZone, formatHour } from "@/lib/run-activity";
import {
  agentTimeCardContent,
  agentTimeSplit,
  availableKinds,
  DEFAULT_WORKING_HOURS,
  defaultKind,
  linkedInShareUrl,
  sharePostText,
  shippedCardContent,
  SHARE_URL,
  shippedSummary,
  xIntentUrl,
} from "@/lib/share-card";
import type { ShareCardKind, ShareWindow, WorkingHours } from "@/lib/share-card";
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  canvasToPng,
  drawShareCard,
  loadCardFonts,
} from "@/lib/share-card-render";
import { shareLinkUrl, shortenShareLink } from "@/lib/share-link";

const KIND_LABELS: Record<ShareCardKind, string> = {
  shipped: "Shipped",
  "agent-time": "Agent time",
};

const HOURS_KEY = "devintern.shareCard.workingHours";

/** Saved working hours; a per-browser convenience, so failures fall back to the default. */
export function readWorkingHours(storage: Storage | undefined): WorkingHours {
  try {
    const raw = storage?.getItem(HOURS_KEY);
    if (!raw) return DEFAULT_WORKING_HOURS;
    const parsed = JSON.parse(raw) as Partial<WorkingHours>;
    const { startHour, endHour } = parsed;
    if (
      typeof startHour === "number" &&
      typeof endHour === "number" &&
      Number.isInteger(startHour) &&
      Number.isInteger(endHour) &&
      startHour >= 0 &&
      endHour <= 24 &&
      startHour < endHour
    ) {
      return { ...DEFAULT_WORKING_HOURS, startHour, endHour };
    }
  } catch {
    // Blocked or corrupt storage: use the default.
  }
  return DEFAULT_WORKING_HOURS;
}

function saveWorkingHours(hours: WorkingHours): void {
  try {
    window.localStorage.setItem(
      HOURS_KEY,
      JSON.stringify({ startHour: hours.startHour, endHour: hours.endHour }),
    );
  } catch {
    // Not remembered; the dialog still works.
  }
}

export function localStorageOrUndefined(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

type Notice = { tone: "ok" | "error"; text: string } | null;

/**
 * Whether the OS share sheet can take an image file (phones, Safari on macOS,
 * Chrome on Windows and ChromeOS). There the image goes into the post itself;
 * elsewhere X and LinkedIn get a link whose preview is the card.
 */
export function canShareImages(nav: Navigator | undefined): boolean {
  try {
    if (!nav?.canShare || typeof File === "undefined") return false;
    return nav.canShare({ files: [new File([""], "card.png", { type: "image/png" })] });
  } catch {
    return false;
  }
}

/** "Share" button for the Stats view; the dialog loads its own stats in the viewer's timezone. */
export function ShareCardButton({ window: statsWindow }: { window: ShareWindow }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Share2 data-icon="inline-start" />
        Share
      </Button>
      <ShareCardDialog open={open} onOpenChange={setOpen} window={statsWindow} />
    </>
  );
}

/**
 * The share dialog, controlled. `initialKind` presets the card each time it
 * opens (Overview prompts, the `#/stats?share=` deep link); without it the
 * dialog picks the stronger card.
 */
export function ShareCardDialog({
  open,
  onOpenChange,
  window: statsWindow,
  initialKind,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  window: ShareWindow;
  initialKind?: ShareCardKind;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Share your results</DialogTitle>
          <DialogDescription>
            Only totals go on the card. Repo, ticket, and team names never appear.
          </DialogDescription>
        </DialogHeader>
        {open ? <ShareCardBody window={statsWindow} initialKind={initialKind} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function ShareCardBody({
  window: statsWindow,
  initialKind,
}: {
  window: ShareWindow;
  initialKind?: ShareCardKind;
}) {
  // Working hours are the viewer's, so bucket activity in the viewer's timezone.
  const zone = browserTimeZone();
  const tz = zone ? `&tz=${encodeURIComponent(zone)}` : "";
  const { data, error } = usePoll(
    `/api/stats?window=${statsWindow}${tz}`,
    parseStatsResponse,
    60_000,
  );
  const stats = data?.stats ?? null;

  const [hours, setHours] = useState<WorkingHours>(() =>
    readWorkingHours(localStorageOrUndefined()),
  );
  const [showBreakdown, setShowBreakdown] = useState(true);
  const [showAgentTime, setShowAgentTime] = useState(true);
  const [kind, setKind] = useState<ShareCardKind | null>(initialKind ?? null);
  const [notice, setNotice] = useState<Notice>(null);
  const [fontsReady, setFontsReady] = useState(false);
  const shareable = useMemo(
    () => canShareImages(typeof navigator === "undefined" ? undefined : navigator),
    [],
  );
  // Made after each draw, so the share sheet opens inside the click (Safari
  // refuses navigator.share once the click's activation is spent).
  const [pngFile, setPngFile] = useState<File | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const summary = useMemo(() => (stats ? shippedSummary(stats) : null), [stats]);
  const split = useMemo(
    () => (stats?.activity ? agentTimeSplit(stats.activity, hours) : null),
    [stats, hours],
  );
  const kinds = summary ? availableKinds(summary, split) : [];
  // Pick the stronger card once data arrives; later the viewer's choice sticks.
  const activeKind =
    kind && kinds.includes(kind) ? kind : summary ? defaultKind(summary, split) : null;

  const content = useMemo(() => {
    if (!summary || !activeKind) return null;
    const options = { window: statsWindow, showBreakdown, showAgentTime };
    return activeKind === "agent-time" && split
      ? agentTimeCardContent(split, summary, options)
      : shippedCardContent(summary, split, options);
  }, [summary, split, activeKind, statsWindow, showBreakdown, showAgentTime]);

  useEffect(() => {
    let live = true;
    void loadCardFonts().then(() => {
      if (live) setFontsReady(true);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx || !content || !summary) return;
    drawShareCard(ctx, { content, summary, split, workingHours: hours });
    if (!shareable || !canvasRef.current) return;
    let live = true;
    const name = `devintern-${content.kind}-${statsWindow}.png`;
    void canvasToPng(canvasRef.current).then((blob) => {
      if (live) setPngFile(blob ? new File([blob], name, { type: "image/png" }) : null);
    });
    return () => {
      live = false;
    };
  }, [content, summary, split, hours, fontsReady, shareable, statsWindow]);

  const updateHours = (next: WorkingHours) => {
    setHours(next);
    saveWorkingHours(next);
  };

  const pngBlob = async (): Promise<Blob | null> =>
    canvasRef.current ? canvasToPng(canvasRef.current) : null;

  const copyImage = async (): Promise<boolean> => {
    const blob = await pngBlob();
    try {
      if (!blob || typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        throw new Error("unsupported");
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return true;
    } catch {
      return false;
    }
  };

  const download = async () => {
    const blob = await pngBlob();
    if (!blob) {
      setNotice({ tone: "error", text: "This browser could not create the image." });
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `devintern-${activeKind ?? "card"}-${statsWindow}.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const onCopy = async () => {
    setNotice(
      (await copyImage())
        ? { tone: "ok", text: "Image copied. Paste it into your post." }
        : { tone: "error", text: "Copying images is not supported here. Download it instead." },
    );
  };

  // Intent links cannot carry an image, so they link to a devintern.com page
  // whose preview image is this card, drawn from the totals in the link.
  const onPost = async (target: "x" | "linkedin") => {
    if (!content || !summary || !activeKind) return;
    // Open the tab inside the click so popup blockers allow it, then point it
    // at the post once the short link is back. `noopener` would return null.
    const popup = window.open("about:blank", "_blank");
    if (popup) popup.opener = null;
    const link = await shortenShareLink(
      shareLinkUrl({
        kind: activeKind,
        options: { window: statsWindow, showBreakdown, showAgentTime },
        summary,
        split,
        workingHours: hours,
      }),
    );
    const url = target === "x" ? xIntentUrl(sharePostText(content), link) : linkedInShareUrl(link);
    if (popup) popup.location.href = url;
    else window.open(url, "_blank", "noopener");
    setNotice({ tone: "ok", text: "The card shows as the link preview." });
  };

  const onShare = async () => {
    if (!content || !pngFile) return;
    try {
      await navigator.share({ files: [pngFile], text: `${sharePostText(content)} ${SHARE_URL}` });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setNotice({ tone: "error", text: "Sharing failed. Download the image instead." });
    }
  };

  if (error) {
    return <p className="text-sm text-danger">Could not load stats: {error}</p>;
  }
  if (!data) {
    return <div className="skeleton aspect-[1200/630] w-full rounded-lg" aria-busy="true" />;
  }
  if (!summary || !content || kinds.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Nothing to share for this window yet. Cards appear once DevIntern merges a PR, finishes an
        automation, or records agent time.
      </p>
    );
  }

  const hourOptions = Array.from({ length: 25 }, (_, hour) => hour);
  return (
    <div className="space-y-4">
      {kinds.length > 1 && activeKind ? (
        <FilterGroup<ShareCardKind>
          options={kinds}
          value={activeKind}
          onChange={(next) => setKind(next)}
          formatLabel={(option) => KIND_LABELS[option]}
        />
      ) : null}

      <canvas
        ref={canvasRef}
        width={CARD_WIDTH}
        height={CARD_HEIGHT}
        data-slot="share-card-canvas"
        role="img"
        aria-label={`${content.headline.before}${content.headline.emphasis}${content.headline.after} ${content.body}`}
        className="block aspect-[1200/630] w-full rounded-lg border border-border"
      />

      <div className="flex flex-wrap items-center gap-x-5 gap-y-3 text-sm">
        <div className="flex items-center gap-2">
          <Checkbox
            id="share-breakdown"
            checked={showBreakdown}
            onCheckedChange={(checked) => setShowBreakdown(checked === true)}
          />
          <Label htmlFor="share-breakdown">Breakdown</Label>
        </div>
        {activeKind === "shipped" && split && split.totalMs > 0 ? (
          <div className="flex items-center gap-2">
            <Checkbox
              id="share-agent-time"
              checked={showAgentTime}
              onCheckedChange={(checked) => setShowAgentTime(checked === true)}
            />
            <Label htmlFor="share-agent-time">Agent time</Label>
          </div>
        ) : null}
        {activeKind === "agent-time" ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="w-full text-muted-foreground sm:w-auto">Working hours (Mon–Fri)</span>
            <HourSelect
              label="Start of working hours"
              value={hours.startHour}
              options={hourOptions.filter((hour) => hour < hours.endHour)}
              onChange={(startHour) => updateHours({ ...hours, startHour })}
            />
            <span className="text-muted-foreground">to</span>
            <HourSelect
              label="End of working hours"
              value={hours.endHour}
              options={hourOptions.filter((hour) => hour > hours.startHour)}
              onChange={(endHour) => updateHours({ ...hours, endHour })}
            />
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-3 border-t border-border pt-4">
        <div className="flex flex-wrap gap-2 sm:justify-end">
          <Button variant="outline" size="sm" onClick={() => void onCopy()}>
            <Copy data-icon="inline-start" />
            Copy image
          </Button>
          <Button variant="outline" size="sm" onClick={() => void download()}>
            <Download data-icon="inline-start" />
            Download
          </Button>
          <Button variant="outline" size="sm" onClick={() => void onPost("linkedin")}>
            LinkedIn
          </Button>
          <Button
            variant={shareable ? "outline" : "default"}
            size="sm"
            onClick={() => void onPost("x")}
          >
            Post on X
          </Button>
          {shareable ? (
            <Button size="sm" disabled={!pngFile} onClick={() => void onShare()}>
              <Share data-icon="inline-start" />
              Share image
            </Button>
          ) : null}
        </div>
        <p
          role="status"
          className={
            notice?.tone === "error"
              ? "text-xs text-danger sm:text-right"
              : "text-xs text-subtle-foreground sm:text-right"
          }
        >
          {notice ? (
            <>
              {notice.tone === "ok" ? <Check className="mr-1 inline size-3.5" /> : null}
              {notice.text}
            </>
          ) : (
            "Totals only. The image is made in your browser; X and LinkedIn links carry the totals for the preview."
          )}
        </p>
      </div>
    </div>
  );
}

function HourSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: number;
  options: number[];
  onChange: (hour: number) => void;
}) {
  return (
    <Select value={String(value)} onValueChange={(next) => onChange(Number(next))}>
      <SelectTrigger size="sm" aria-label={label} className="w-24">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {options.map((hour) => (
            <SelectItem key={hour} value={String(hour)}>
              {hour === 24 ? "24:00" : formatHour(hour)}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
