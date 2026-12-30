/**
 * Who this browser is to the dashboard (`GET /api/access/me`) and what it may
 * do. Read once per page load; the server enforces every level regardless, so
 * an unknown answer (older server, demo) leaves controls enabled.
 */

import { createContext, useContext } from "react";

export type AccessLevel = "read" | "act" | "admin";

const LEVELS: readonly AccessLevel[] = ["read", "act", "admin"];

export type AccessCaller =
  | { kind: "local" }
  | { kind: "tailscale"; login: string; name: string }
  | { kind: "token"; tokenId: string; label: string; level: AccessLevel }
  | { kind: "remote-anonymous"; origin: string };

/** `GET /api/access/me` body. */
export interface AccessMe {
  caller: AccessCaller;
  level: AccessLevel | null;
  /** Level chats about a run, PR or automation need (`page_chat_level`). */
  pageChatLevel?: PageChatLevel;
}

export type PageChatLevel = "admin" | "act";

const READ_ONLY = "Read-only from this device";
const TAILSCALE_REMEDY = "ask the worker owner to add your Tailscale login to [dashboard.access]";

/** Tooltip on controls a Tailscale caller without `act` may not use. */
export const READ_ONLY_HINT = `${READ_ONLY}: ${TAILSCALE_REMEDY}`;

/** How this caller could get a higher level. */
function accessRemedy(caller: AccessCaller): string {
  switch (caller.kind) {
    case "tailscale":
      return TAILSCALE_REMEDY;
    case "token":
      return "this access token's level is too low";
    // A local caller is always admin, so only anonymous ones get here.
    case "local":
    case "remote-anonymous":
      return "open the dashboard on the worker's machine, use an access token, or sign in through Tailscale Serve";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLevel(value: unknown): AccessLevel | null {
  return LEVELS.find((level) => level === value) ?? null;
}

function parseCaller(value: unknown): AccessCaller | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case "local":
      return { kind: "local" };
    case "tailscale":
      return typeof value.login === "string"
        ? {
            kind: "tailscale",
            login: value.login,
            name: typeof value.name === "string" ? value.name : value.login,
          }
        : null;
    case "token": {
      const level = parseLevel(value.level);
      return typeof value.label === "string" && typeof value.tokenId === "string" && level
        ? { kind: "token", tokenId: value.tokenId, label: value.label, level }
        : null;
    }
    case "remote-anonymous":
      return {
        kind: "remote-anonymous",
        origin: typeof value.origin === "string" ? value.origin : "",
      };
    default:
      return null;
  }
}

/** Parse the `/api/access/me` body; null when it is not one. */
export function parseAccessMe(value: unknown): AccessMe | null {
  if (!isRecord(value)) return null;
  const caller = parseCaller(value.caller);
  if (!caller) return null;
  // A server that does not report it predates the setting; `admin` is the safe reading.
  const pageChatLevel: PageChatLevel = value.pageChatLevel === "act" ? "act" : "admin";
  return { caller, level: parseLevel(value.level), pageChatLevel };
}

/** Fetch `/api/access/me`; null when the server does not answer it. */
export async function fetchAccessMe(): Promise<AccessMe | null> {
  try {
    const response = await fetch("/api/access/me");
    if (!response.ok) return null;
    return parseAccessMe(await response.json());
  } catch {
    return null;
  }
}

const AccessContext = createContext<AccessMe | null>(null);

/** Provides the page's `AccessMe` (null until loaded or when unknown). */
export const AccessProvider = AccessContext.Provider;

/** The page's caller, or null while unknown. */
export function useAccess(): AccessMe | null {
  return useContext(AccessContext);
}

/** Whether `me` may use a control that needs `level` (unknown callers may). */
export function accessAllows(me: AccessMe | null, level: AccessLevel): boolean {
  if (!me) return true;
  return me.level !== null && LEVELS.indexOf(me.level) >= LEVELS.indexOf(level);
}

/** The level page chats need on this worker (`admin` until the page knows better). */
export function pageChatLevelOf(me: AccessMe | null): AccessLevel {
  return me?.pageChatLevel ?? "admin";
}

/** Whether this device may start or open chats about a run, PR or automation. */
export function usePageChatAllowed(): boolean {
  const me = useAccess();
  return accessAllows(me, pageChatLevelOf(me));
}

/** Why `me` may not use a control that needs `level`; undefined when it may. */
export function accessHint(me: AccessMe | null, level: AccessLevel): string | undefined {
  if (!me || accessAllows(me, level)) return undefined;
  const limit =
    level === "admin" && accessAllows(me, "act") ? "Needs admin access on this worker" : READ_ONLY;
  return `${limit}: ${accessRemedy(me.caller)}`;
}

/**
 * Gate for a control that needs `level`: `allowed`, and the tooltip to show
 * when it is not.
 */
export function useAccessGate(level: AccessLevel): { allowed: boolean; hint?: string } {
  const me = useAccess();
  const hint = accessHint(me, level);
  return hint ? { allowed: false, hint } : { allowed: true };
}

/** Short label for the sidebar identity indicator. */
export function callerLabel(caller: AccessCaller): string {
  switch (caller.kind) {
    case "local":
      return "this machine";
    case "tailscale":
      return caller.login;
    case "token":
      return `token: ${caller.label}`;
    case "remote-anonymous":
      return "remote device";
  }
}
