import { useEffect, useRef, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { Icon } from "@laber/ui";
import { useActivity } from "@/lib/activity";
import ActivityPanel from "@/components/ActivityPanel";
import AppSidebar, { ActivityLauncher } from "@/components/AppSidebar";

export default function Layout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const launcher = useRef<HTMLButtonElement>(null);
  const { open: activityOpen } = useActivity();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => {
    setSidebarOpen(false);
  }, [pathname, activityOpen]);

  // Keep the drawer content mounted only while open or sliding out, so
  // the hidden drawer never duplicates the desktop sidebar's controls.
  const [drawerMounted, setDrawerMounted] = useState(false);
  const drawer = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!sidebarOpen || !drawerMounted) return;
    drawer.current?.querySelector("a")?.focus({ preventScroll: true });
    const desktop = matchMedia("(min-width: 48rem)");
    const close = () => setSidebarOpen(false);
    desktop.addEventListener("change", close);
    return () => desktop.removeEventListener("change", close);
  }, [sidebarOpen, drawerMounted]);

  useEffect(() => {
    if (sidebarOpen) {
      setDrawerMounted(true);
      return;
    }
    if (drawerMounted && !activityOpen) launcher.current?.focus();
    let cancelled = false;
    const transitions = drawer.current?.getAnimations() ?? [];
    void Promise.allSettled(transitions.map((t) => t.finished)).then(
      () => {
        if (!cancelled) setDrawerMounted(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [sidebarOpen, drawerMounted, activityOpen]);

  return (
    <div
      className="safe-area flex h-dvh overflow-hidden"
      onClick={() => setSidebarOpen(false)}
    >
      <aside
        inert={activityOpen}
        className="bg-surface-1 border-border hidden w-60 shrink-0 flex-col border-r md:flex"
      >
        <AppSidebar />
      </aside>

      <div
        id="navigation-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
        onKeyDown={(event) => {
          if (event.key === "Escape") setSidebarOpen(false);
        }}
        className={`fixed inset-0 z-40 md:hidden ${
          sidebarOpen ? "" : "pointer-events-none"
        }`}
        onClick={(e) => e.stopPropagation()}
        inert={!sidebarOpen || activityOpen}
      >
        <button
          className={`drawer-backdrop absolute inset-0 bg-black/50 ${
            sidebarOpen ? "opacity-100" : "opacity-0"
          }`}
          onClick={() => setSidebarOpen(false)}
          aria-label="Close sidebar"
          tabIndex={-1}
        ></button>
        <aside
          ref={drawer}
          className={`drawer safe-area bg-surface-1 border-border relative z-50 flex h-full w-60 flex-col border-r ${
            sidebarOpen ? "translate-x-0" : "-translate-x-full"
          }`}
        >
          {drawerMounted && (
            <AppSidebar onNavigate={() => setSidebarOpen(false)} />
          )}
        </aside>
      </div>

      <div
        inert={sidebarOpen || activityOpen}
        className="flex min-w-0 flex-1 flex-col [contain:paint]"
      >
        <header className="bg-surface-1/80 border-border flex items-center gap-3 border-b px-4 py-3 backdrop-blur-md md:hidden pointer-coarse:py-1">
          <button
            ref={launcher}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setSidebarOpen(true);
            }}
            className="text-text-secondary hover:bg-surface-2 hover:text-text-primary -ml-1 rounded-md p-1 active:scale-[0.96]"
            aria-label="Open sidebar"
            title="Open sidebar"
            aria-controls="navigation-drawer"
            aria-expanded={sidebarOpen}
          >
            <Icon>
              <path d="M2 4h12M2 8h12M2 12h12" />
            </Icon>
          </button>
          <span className="font-mono text-sm font-bold tracking-tight">
            laber
          </span>
          <ActivityLauncher iconOnly />
        </header>

        <main className="flex-1 [scrollbar-gutter:stable] overflow-y-auto overscroll-contain">
          <div className="mx-auto w-full max-w-6xl p-4 sm:p-6 md:p-8">
            {children}
          </div>
        </main>
      </div>

      <ActivityPanel />
    </div>
  );
}
