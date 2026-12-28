import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  ArrowRight,
  Inbox,
  TerminalSquare,
  ChartNoAxesCombined,
  GitPullRequest,
  LayoutDashboard,
  ListTodo,
  ListTree,
  Plus,
  Settings2,
  ScrollText,
  Workflow,
} from "lucide-react";

import { AssistantLauncher } from "@/components/assistant/AssistantLauncher";
import { NewTaskDialog } from "@/components/NewTaskDialog";
import { NotificationBell } from "@/components/notifications/NotificationBell";
import { SidebarHelp } from "@/components/SidebarHelp";
import { StatusStrip } from "@/components/StatusStrip";
import { Button } from "@/components/ui/button";
import { AgentPrsView } from "@/views/AgentPrsView";
import { RenderBoundary } from "@/components/RenderBoundary";
import { AutomationsView } from "@/views/AutomationsView";
import { LogsView } from "@/views/LogsView";
import { RunDetailView } from "@/views/RunDetailView";
import { RunsView } from "@/views/RunsView";
import { AutomationDetailView } from "@/views/AutomationDetailView";
import { StatsView } from "@/views/StatsView";
import { OverviewView } from "@/views/OverviewView";
import { WorkspaceView } from "@/views/WorkspaceView";
import { InboxView } from "@/views/InboxView";
import { PlanDetailView } from "@/views/PlanDetailView";
import { PlansView } from "@/views/PlansView";
import { AccessProvider, fetchAccessMe, useAccessGate } from "@/lib/access";
import type { AccessMe } from "@/lib/access";
import { demoCtaUrl, isDemoMode } from "@/lib/demo";
import { documentTitle, pageTitles } from "@/lib/page-title";
import {
  INBOX_HASH,
  parseHash,
  PLANS_HASH,
  prDiffHash,
  redirectHash,
  RUNS_HASH,
  runHash,
  runsHash,
} from "@/lib/routes";
import { centerHorizontally } from "@/lib/scroll";
import { useScrollMemory } from "@/lib/scroll-memory";
import type { PrDiffTarget, Route, RunsQuery } from "@/lib/routes";
import { cn } from "@/lib/utils";

const sections = [
  { label: "Overview", hash: "#/", view: "overview", icon: LayoutDashboard },
  { label: "Inbox", hash: INBOX_HASH, view: "inbox", icon: Inbox },
  { label: "Runs", hash: RUNS_HASH, view: "runs", icon: ListTodo },
  { label: "Orchestrator", hash: PLANS_HASH, view: "plans", icon: ListTree },
  { label: "Automations", hash: "#/automations", view: "automations", icon: Workflow },
  { label: "Pull requests", hash: "#/prs", view: "prs", icon: GitPullRequest },
  { label: "Statistics", hash: "#/stats", view: "stats", icon: ChartNoAxesCombined },
  { label: "Workspace", hash: "#/workspace", view: "workspace", icon: Settings2 },
  { label: "Logs", hash: "#/logs", view: "logs", icon: ScrollText },
] as const;

// The diff viewer and its syntax highlighter load only when a diff is opened.
const PrDiffView = lazy(() => import("@/views/PrDiffView"));

function PrDiffPage({ target }: { target: PrDiffTarget }) {
  return (
    <RenderBoundary
      key={prDiffHash(target)}
      fallback="Could not load the diff viewer. Reload the page to try again."
    >
      <Suspense fallback={<p className="muted-text text-sm">Loading diff viewer…</p>}>
        <PrDiffView target={target} />
      </Suspense>
    </RenderBoundary>
  );
}

/** Topbar title; detail pages link back to their list. */
function PageTitle({ route }: { route: Route }) {
  const crumb = (href: string, item: string) => (
    <>
      <a href={href}>{pageTitles[route.view]}</a> <span>/ {item}</span>
    </>
  );
  return (
    <h1 className="dashboard-page-title">
      {route.view === "run"
        ? crumb(RUNS_HASH, `#${route.id}`)
        : route.view === "pr-diff"
          ? crumb("#/prs", `#${route.target.number}`)
          : route.view === "plan"
            ? crumb(PLANS_HASH, route.id)
            : route.view === "automation"
              ? crumb("#/automations", route.id)
              : pageTitles[route.view]}
    </h1>
  );
}

/** Route for the current hash, first rewriting a retired hash in place (no history entry). */
const currentHash = (): Route => {
  const redirect = redirectHash(window.location.hash);
  if (redirect !== null) {
    window.history.replaceState(window.history.state, "", redirect);
    return parseHash(redirect);
  }
  return parseHash(window.location.hash);
};
const openRun = (id: number): void => {
  window.location.hash = runHash(id);
};

const NO_RUNS_QUERY: RunsQuery = {};

/** Read `/api/access/me` once per page load. */
function useAccessMe(): AccessMe | null {
  const [me, setMe] = useState<AccessMe | null>(null);
  useEffect(() => {
    if (isDemoMode()) return;
    let cancelled = false;
    void fetchAccessMe().then((value) => {
      if (!cancelled) setMe(value);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return me;
}

export function App() {
  const me = useAccessMe();
  return (
    <AccessProvider value={me}>
      <DashboardShell />
    </AccessProvider>
  );
}

function DashboardShell() {
  const [route, setRoute] = useState<Route>(currentHash);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const newTask = useAccessGate("act");
  const rememberScroll = useScrollMemory(route);

  // Before paint, so the browser's history menu lists the page under its own title.
  useLayoutEffect(() => {
    document.title = documentTitle(route);
  }, [route]);

  // Replace the entry so one Back leaves the list; replaceState fires no hashchange.
  const changeRunsQuery = useCallback((query: RunsQuery) => {
    const hash = runsHash(query);
    window.history.replaceState(window.history.state, "", hash);
    setRoute(parseHash(hash));
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      rememberScroll();
      setRoute(currentHash());
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [rememberScroll]);

  // Centre the active tab when the tab row scrolls (narrow screens) and show an
  // edge fade only on the side that still has hidden tabs.
  useEffect(() => {
    const nav = document.querySelector<HTMLElement>(".dashboard-nav");
    const fades = () => {
      if (!nav) return;
      const start = nav.scrollLeft > 2;
      const end = nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 2;
      nav.style.setProperty("--nav-fade-start", start ? "36px" : "0px");
      nav.style.setProperty("--nav-fade-end", end ? "36px" : "0px");
    };
    const reveal = () => {
      const active = nav?.querySelector(".dashboard-nav-link-active");
      // Scroll only the tab row: resize fires as a phone's URL bar hides on
      // scroll, and scrollIntoView would also scroll the page back to the top.
      if (nav && active) centerHorizontally(nav, active);
      fades();
    };
    reveal();
    // Web fonts change tab widths after first paint; centre again once loaded.
    void document.fonts?.ready.then(reveal);
    nav?.addEventListener("scroll", fades, { passive: true });
    // A resize can clip the active tab again; debounce so a drag costs one scroll.
    // Height-only resizes (a phone's URL bar hiding mid-scroll) cannot clip it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let width = window.innerWidth;
    const onResize = () => {
      if (window.innerWidth === width) return;
      width = window.innerWidth;
      clearTimeout(timer);
      timer = setTimeout(reveal, 100);
    };
    window.addEventListener("resize", onResize);
    return () => {
      clearTimeout(timer);
      nav?.removeEventListener("scroll", fades);
      window.removeEventListener("resize", onResize);
    };
  }, [route.view]);

  const currentSection =
    route.view === "run"
      ? "runs"
      : route.view === "automation"
        ? "automations"
        : route.view === "plan"
          ? "plans"
          : route.view === "pr-diff"
            ? "prs"
            : route.view;

  return (
    <div className="dashboard-shell">
      <aside className="dashboard-sidebar">
        <a className="dashboard-brand" href="#/" aria-label="DevIntern dashboard home">
          <span className="dashboard-brand-mark" aria-hidden="true">
            <TerminalSquare size={17} strokeWidth={2.25} />
          </span>
          <span className="dashboard-brand-name">
            DevIntern <small>Dashboard</small>
          </span>
        </a>

        <nav className="dashboard-nav" aria-label="Dashboard sections">
          {sections.map((section) => {
            const Icon = section.icon;
            const active = currentSection === section.view;
            return (
              <a
                key={section.view}
                href={section.hash}
                aria-current={active ? "page" : undefined}
                className={cn("dashboard-nav-link", active && "dashboard-nav-link-active")}
              >
                <Icon size={18} strokeWidth={active ? 2.2 : 1.8} aria-hidden="true" />
                <span>{section.label}</span>
              </a>
            );
          })}
        </nav>

        <SidebarHelp />
      </aside>

      <div className="dashboard-main">
        <header className="dashboard-topbar">
          <PageTitle route={route} />
          <StatusStrip />
          {isDemoMode() ? (
            <>
              <NotificationBell />
              <span
                className="dashboard-demo-badge"
                title="A recorded snapshot of a real worker. Actions are disabled."
              >
                Read-only demo
              </span>
              <Button size="sm" className="dashboard-demo-cta" asChild>
                <a href={demoCtaUrl()} target="_top">
                  Try it on your repo
                  <ArrowRight aria-hidden="true" />
                </a>
              </Button>
            </>
          ) : (
            // On phones this group moves up to the brand row (see styles.css).
            <div className="dashboard-topbar-actions">
              <NotificationBell />
              <Button
                size="sm"
                className="dashboard-new-task"
                aria-label="New task"
                disabled={!newTask.allowed}
                title={newTask.hint}
                onClick={() => setNewTaskOpen(true)}
              >
                <Plus aria-hidden="true" />
                <span className="new-task-label">New task</span>
              </Button>
              <NewTaskDialog open={newTaskOpen} onOpenChange={setNewTaskOpen} />
            </div>
          )}
        </header>

        <main className="dashboard-content">
          {route.view === "overview" ? <OverviewView /> : null}
          {route.view === "runs" ? (
            <RunsView
              onOpenRun={openRun}
              query={route.query ?? NO_RUNS_QUERY}
              onQueryChange={changeRunsQuery}
            />
          ) : null}
          {route.view === "run" ? (
            <RunDetailView
              key={route.id}
              runId={route.id}
              onBack={() => (window.location.hash = RUNS_HASH)}
            />
          ) : null}
          {route.view === "automations" ? <AutomationsView onOpenRun={openRun} /> : null}
          {route.view === "automation" ? (
            <AutomationDetailView key={route.id} automationId={route.id} />
          ) : null}
          {route.view === "prs" ? <AgentPrsView /> : null}
          {route.view === "pr-diff" ? <PrDiffPage target={route.target} /> : null}
          {route.view === "stats" ? <StatsView share={route.share} /> : null}
          {route.view === "logs" ? <LogsView /> : null}
          {route.view === "workspace" ? <WorkspaceView /> : null}
          {route.view === "inbox" ? <InboxView /> : null}
          {route.view === "plans" ? <PlansView /> : null}
          {route.view === "plan" ? <PlanDetailView key={route.id} planId={route.id} /> : null}
        </main>

        {/* Phones: help and feedback sit at the end of the page instead of the brand row. */}
        <footer className="dashboard-mobile-footer">
          <SidebarHelp />
        </footer>
      </div>

      {/* Floats bottom right on every page; the drawer opens from the same side. */}
      <AssistantLauncher route={route} />
    </div>
  );
}
