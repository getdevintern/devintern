/** Colors and icons of the outcome panel, by tone. */

import { CircleCheck, CirclePause, CircleX, Info, OctagonAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import type { StatusTone } from "@/components/shared";

export const PANEL_TONES: Record<StatusTone, string> = {
  success: "border-transparent",
  warning: "border-warning-border bg-warning-subtle",
  danger: "border-danger-border bg-danger-subtle",
  info: "border-info-border bg-info-subtle",
  attention: "border-attention-border bg-attention-subtle",
  neutral: "border-border bg-card",
};

export const ICON_TONES: Record<StatusTone, string> = {
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
  info: "text-info",
  attention: "text-attention",
  neutral: "text-neutral",
};

export const PANEL_ICONS: Record<StatusTone, LucideIcon> = {
  success: CircleCheck,
  warning: CirclePause,
  danger: CircleX,
  info: Info,
  attention: OctagonAlert,
  neutral: Info,
};
