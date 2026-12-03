/**
 * Response: assistant markdown rendered with Streamdown (AI Elements
 * pattern), locked down because assistant output is untrusted.
 *
 * - No raw HTML: Streamdown's default `rehype-raw` is left out, so an HTML tag
 *   in the text renders as literal text, never as an element.
 * - `rehype-sanitize` stays in the plugin list (Streamdown's own schema).
 * - `rehype-harden` allows links only to this dashboard and a few known
 *   hosts, images only from this dashboard's API, and no `data:` images, with
 *   `defaultOrigin` set so relative URLs resolve against the dashboard.
 * - Streamdown's link-safety prompt guards every external link; links inside
 *   the dashboard open directly.
 */

import { memo } from "react";
import type { ComponentProps } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";
import type { LinkSafetyConfig, StreamdownProps } from "streamdown";

import { cn } from "@/lib/utils";

/** Hosts besides the dashboard that assistant links may point at. */
const ALLOWED_LINK_HOSTS = ["https://devintern.com/", "https://github.com/", "https://gitlab.com/"];

type Pluggable = NonNullable<StreamdownProps["rehypePlugins"]>[number];
type RehypePlugin = Extract<Pluggable, (...args: never[]) => unknown>;

function dashboardOrigin(): string {
  return typeof window === "undefined" ? "http://localhost" : window.location.origin;
}

/**
 * Rehype plugins for untrusted markdown: Streamdown's defaults minus
 * `rehype-raw`, with `rehype-harden` restricted.
 *
 * @param origin - The dashboard origin relative URLs resolve against
 */
export function hardenedRehypePlugins(origin: string): Pluggable[] {
  const { sanitize, harden: hardenEntry } = defaultRehypePlugins;
  // Fail closed: never render untrusted markdown without these two.
  if (!sanitize || !hardenEntry) throw new Error("Streamdown no longer ships sanitize/harden");
  const harden = (Array.isArray(hardenEntry) ? hardenEntry[0] : hardenEntry) as RehypePlugin;
  const plugins: Pluggable[] = [
    sanitize,
    [
      harden,
      {
        defaultOrigin: origin,
        allowedLinkPrefixes: [`${origin}/`, ...ALLOWED_LINK_HOSTS],
        allowedImagePrefixes: [`${origin}/api/`],
        allowDataImages: false,
        allowedProtocols: [],
        blockedLinkClass: "text-muted-foreground",
        blockedImageClass:
          "inline-block rounded-sm border border-border bg-muted px-1.5 text-xs text-muted-foreground",
      },
    ],
  ];
  return plugins;
}

function linkSafety(origin: string): LinkSafetyConfig {
  return {
    enabled: true,
    // In-dashboard links (`#/runs/42`, `/api/...`) skip the confirmation.
    onLinkCheck: (url) =>
      url.startsWith("#") || url.startsWith("/") || url.startsWith(`${origin}/`),
  };
}

type ResponseProps = Omit<
  ComponentProps<typeof Streamdown>,
  "rehypePlugins" | "linkSafety" | "skipHtml"
>;

export const Response = memo(function Response({ className, ...props }: ResponseProps) {
  const origin = dashboardOrigin();
  return (
    <Streamdown
      className={cn(
        "assistant-markdown size-full text-[0.8125rem] leading-relaxed text-foreground/90 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        className,
      )}
      rehypePlugins={hardenedRehypePlugins(origin)}
      linkSafety={linkSafety(origin)}
      controls={{ code: { copy: true, download: false }, table: false, mermaid: false }}
      {...props}
    />
  );
});
