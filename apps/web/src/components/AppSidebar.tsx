import type { ReactNode } from "react";
import { Link, useRouter, useRouterState } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Icon } from "@laber/ui";
import { leaveApp, signOut, useSession } from "@/lib/auth";
import { useTheme } from "@/lib/theme";
import { useActivity } from "@/lib/activity";

type NavIconName =
  | "grid"
  | "layers"
  | "cpu"
  | "server"
  | "repository"
  | "backup"
  | "system";

const NAV_ICONS: Record<NavIconName, ReactNode> = {
  grid: (
    <>
      <rect x="1.5" y="1.5" width="5" height="5" rx="1" />
      <rect x="9.5" y="1.5" width="5" height="5" rx="1" />
      <rect x="1.5" y="9.5" width="5" height="5" rx="1" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="1" />
    </>
  ),
  layers: (
    <>
      <path d="M8 1.5L14.5 5.5L8 9.5L1.5 5.5Z" />
      <path d="M1.5 8L8 12L14.5 8" />
      <path d="M1.5 10.5L8 14.5L14.5 10.5" />
    </>
  ),
  cpu: (
    <>
      <rect x="4" y="4" width="8" height="8" rx="1" />
      <path d="M6.5 1.5V4M9.5 1.5V4M6.5 12V14.5M9.5 12V14.5M1.5 6.5H4M1.5 9.5H4M12 6.5H14.5M12 9.5H14.5" />
    </>
  ),
  server: (
    <>
      <rect x="2" y="2.5" width="12" height="4.5" rx="1" />
      <rect x="2" y="9" width="12" height="4.5" rx="1" />
      <path d="M4.5 4.75h.01M4.5 11.25h.01" />
    </>
  ),
  repository: (
    <>
      <path d="M1.5 4.5a1 1 0 011-1h3.5l1.5 2h6a1 1 0 011 1v6a1 1 0 01-1 1h-11a1 1 0 01-1-1z" />
      <path d="M1.5 6.5h13" />
    </>
  ),
  backup: (
    <>
      <path d="M2 4.5h12v2H2z" />
      <path d="M3 6.5v7h10v-7M6.5 9.5h3" />
    </>
  ),
  system: (
    <>
      <path d="M1.5 5H8M12 5h2.5M1.5 11H4M8 11h6.5" />
      <circle cx="10" cy="5" r="2" />
      <circle cx="6" cy="11" r="2" />
    </>
  ),
};

const nav: Array<{ to: string; label: string; icon: NavIconName }> = [
  { to: "/", label: "Dashboard", icon: "grid" },
  { to: "/stacks", label: "Stacks", icon: "layers" },
  { to: "/core", label: "Traefik", icon: "cpu" },
  { to: "/backups", label: "Backups", icon: "backup" },
];

const bottomNav: Array<{ to: string; label: string; icon: NavIconName }> =
  [
    { to: "/hosts", label: "Hosts", icon: "server" },
    {
      to: "/settings/repository",
      label: "Repository",
      icon: "repository",
    },
    { to: "/settings/system", label: "System", icon: "system" },
  ];

function useIsActive(href: string) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  if (href === "/") return pathname === "/";
  return pathname.startsWith(href);
}

function NavLink({
  to,
  label,
  icon,
  onNavigate,
}: {
  to: string;
  label: string;
  icon: NavIconName;
  onNavigate?: () => void;
}) {
  const active = useIsActive(to);
  return (
    <Link
      to={to}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      className={`relative flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm active:scale-[0.98] ${
        active
          ? "bg-accent/10 text-text-primary font-medium"
          : "text-text-secondary hover:bg-surface-2 hover:text-text-primary"
      }`}
    >
      {active && (
        <span className="bg-accent absolute top-2 bottom-2 -left-3 w-0.5 rounded-full" />
      )}
      <Icon className={active ? "text-accent" : "opacity-60"}>
        {NAV_ICONS[icon]}
      </Icon>
      {label}
    </Link>
  );
}

export function ActivityLauncher({
  onNavigate,
  iconOnly,
}: {
  onNavigate?: () => void;
  iconOnly?: boolean;
}) {
  const { hasRunning, open, setOpen } = useActivity();
  const openPanel = () => {
    setOpen(true);
    onNavigate?.();
  };
  if (iconOnly) {
    return (
      <button
        type="button"
        onClick={openPanel}
        className={`relative ml-auto rounded-md p-1 active:scale-[0.96] ${
          open
            ? "bg-accent/10 text-accent"
            : "text-text-secondary hover:bg-surface-2 hover:text-text-primary"
        }`}
        aria-label="Open activity panel"
        title="Open activity panel"
        aria-expanded={open}
        aria-controls="activity-panel"
      >
        <Icon>
          <path d="M8 1.5v5l3 1.5" />
          <circle cx="8" cy="8" r="6.5" />
        </Icon>
        {hasRunning && (
          <span className="bg-accent absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full"></span>
        )}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={openPanel}
      className={`relative flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm active:scale-[0.98] ${
        open
          ? "bg-accent/10 text-text-primary font-medium"
          : "text-text-secondary hover:bg-surface-2 hover:text-text-primary"
      }`}
      aria-expanded={open}
      aria-controls="activity-panel"
    >
      {open && (
        <span className="bg-accent absolute top-2 bottom-2 -left-3 w-0.5 rounded-full" />
      )}
      <Icon className={open ? "text-accent" : "opacity-60"}>
        <path d="M8 1.5v5l3 1.5" />
        <circle cx="8" cy="8" r="6.5" />
      </Icon>
      Activity
      {hasRunning && (
        <span className="bg-accent ml-auto h-2 w-2 rounded-full" />
      )}
    </button>
  );
}

export default function AppSidebar({
  onNavigate,
}: {
  onNavigate?: () => void;
}) {
  const { preference, cycle } = useTheme();
  const { data: session } = useSession();
  const router = useRouter();
  const queryClient = useQueryClient();
  const user = session?.user;

  async function handleSignOut() {
    await signOut();
    await leaveApp(router, queryClient);
  }

  return (
    <>
      <div className="border-border flex items-center gap-2.5 border-b px-5 py-4">
        <span className="bg-accent shadow-accent/30 flex h-7 w-7 items-center justify-center rounded-lg font-mono text-sm font-bold text-white shadow-md">
          l
        </span>
        <span className="font-mono text-lg font-bold tracking-tight">
          laber
        </span>
        <span className="bg-accent/10 text-accent rounded px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase">
          homelab
        </span>
      </div>

      <nav className="flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-3">
        {nav.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            label={item.label}
            icon={item.icon}
            onNavigate={onNavigate}
          />
        ))}
      </nav>

      <div className="border-border space-y-0.5 border-t p-3">
        {bottomNav.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            label={item.label}
            icon={item.icon}
            onNavigate={onNavigate}
          />
        ))}
        <ActivityLauncher onNavigate={onNavigate} />
      </div>

      <div className="border-border border-t px-4 py-3">
        <div className="flex items-center justify-between">
          <div className="min-h-9 min-w-0">
            <p
              className="text-text-primary truncate text-sm font-medium"
              title={user?.name}
            >
              {user?.name ?? ""}
            </p>
            <p
              className="text-text-muted truncate text-xs"
              title={user?.email}
            >
              {user?.email ?? ""}
            </p>
          </div>
          <div className="flex items-center gap-0.5">
            <button
              onClick={cycle}
              className="text-text-muted hover:text-text-primary hover:bg-surface-2 rounded-md p-1.5 active:scale-[0.96]"
              title={`Theme: ${preference}`}
              aria-label={`Theme: ${preference} (click to change)`}
            >
              {preference === "system" ? (
                <Icon>
                  <rect x="1.5" y="2.5" width="13" height="9" rx="1.5" />
                  <path d="M5.5 14h5M8 11.5V14" />
                </Icon>
              ) : preference === "dark" ? (
                <Icon>
                  <path d="M13.5 8.5a5.5 5.5 0 01-7-7 5.5 5.5 0 107 7z" />
                </Icon>
              ) : (
                <Icon>
                  <circle cx="8" cy="8" r="3.5" />
                  <path d="M8 1.5v1M8 13.5v1M1.5 8h1M13.5 8h1M3.4 3.4l.7.7M11.9 11.9l.7.7M3.4 12.6l.7-.7M11.9 4.1l.7-.7" />
                </Icon>
              )}
            </button>
            <button
              onClick={handleSignOut}
              className="text-text-muted hover:text-danger hover:bg-danger/10 rounded-md p-1.5 active:scale-[0.96]"
              title="Sign out"
              aria-label="Sign out"
            >
              <Icon>
                <path d="M6 14H3a1 1 0 01-1-1V3a1 1 0 011-1h3M11 11l3-3-3-3M6 8h8" />
              </Icon>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
