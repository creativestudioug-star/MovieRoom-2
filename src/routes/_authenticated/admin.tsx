import { createFileRoute, isRedirect, Link, Outlet, redirect, useRouter } from "@tanstack/react-router";
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  BarChart3,
  Clapperboard,
  Code2,
  CreditCard,
  FolderTree,
  Gauge,
  Gift,
  Home,
  ListVideo,
  Menu,
  MessageCircle,
  MonitorSmartphone,
  PanelLeftClose,
  PanelLeftOpen,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Tags,
  Ticket,
  Users,
  Wrench,
} from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { verifyAdminSessionFn } from "@/lib/admin.functions";
import {
  clearCachedAdminSession,
  setCachedAdminSession,
  type AdminSessionResult,
} from "@/lib/admin-session-cache";
import { Logo } from "@/components/ms/Logo";
import { Spinner } from "@/components/ms/PageHeader";

const AdminMfaGate = lazy(() =>
  import("@/components/ms/admin/AdminMfaGate").then((m) => ({ default: m.AdminMfaGate })),
);

const AdminAuthenticatorManager = lazy(() =>
  import("@/components/ms/admin/AdminAuthenticatorManager").then((m) => ({
    default: m.AdminAuthenticatorManager,
  })),
);

export const Route = createFileRoute("/_authenticated/admin")({
  beforeLoad: async ({ context }) => {
    try {
      const currentUserId = context.userId;
      const adminSession: AdminSessionResult = await verifyAdminSessionFn({
        data: { fresh: true },
      });
      if (adminSession.isAdmin) {
        setCachedAdminSession(currentUserId, adminSession);
      } else {
        clearCachedAdminSession();
      }

      if (!adminSession.isAdmin) {
        if (typeof window !== "undefined") {
          const res = await fetch("/api/maintenance/status", { cache: "no-store" }).catch(() => null);
          if (res?.ok) {
            const st = (await res.json().catch(() => null)) as { maintenance_enabled?: boolean } | null;
            if (st?.maintenance_enabled) {
              throw redirect({ to: "/maintenance" });
            }
          }
        }
        throw redirect({ to: "/" });
      }
      return { adminSession };
    } catch (err) {
      if (isRedirect(err) || (err && typeof err === "object" && "to" in err)) throw err;
      clearCachedAdminSession();
      throw redirect({ to: "/auth", search: { redirect: "/admin" } });
    }
  },
  head: () => ({
    meta: [{ title: "Admin — MovieStream" }, { name: "robots", content: "noindex" }],
  }),
  component: AdminLayout,
});

const NAV = [
  { to: "/admin", label: "Overview", icon: BarChart3, exact: true },
  { to: "/admin/maintenance", label: "Maintenance Mode", icon: Wrench },
  { to: "/admin/security", label: "Security Events", icon: ShieldAlert },
  { to: "/admin/performance", label: "Web Vitals", icon: Gauge },
  { to: "/admin/movies", label: "Movies", icon: Clapperboard },
  { to: "/admin/series", label: "Series & episodes", icon: ListVideo },
  { to: "/admin/categories", label: "Genres & categories", icon: FolderTree },
  { to: "/admin/users", label: "Users", icon: Users },
  { to: "/admin/whatsapp-welcome", label: "WhatsApp Welcome", icon: MessageCircle },
  { to: "/admin/payments", label: "Payments", icon: CreditCard },
  { to: "/admin/plans", label: "Subscriptions", icon: Tags },
  { to: "/admin/promo-codes", label: "Promo Codes", icon: Ticket },
  { to: "/admin/referrals", label: "Referral Management", icon: Gift },
  { to: "/admin/devices", label: "Device Management", icon: MonitorSmartphone },
  { to: "/admin/munowatch", label: "Munowatch Auto-Sync", icon: Radio },
  { to: "/admin/api", label: "Developer API", icon: Code2 },
  { to: "/admin/android-app", label: "Android App Management", icon: Smartphone },
] as const;

const NavLinks = memo(function NavLinks({
  collapsed = false,
  onPick,
}: {
  collapsed?: boolean;
  onPick?: () => void;
}) {
  return (
    <nav className="shrink-0 space-y-1">
      {NAV.map((n) => (
        <Link
          key={n.to}
          to={n.to}
          preload="intent"
          onClick={onPick}
          title={n.label}
          activeOptions={{ exact: "exact" in n }}
          className={cn(
            "flex min-h-[42px] items-center gap-3 rounded-lg px-3 py-2 text-sm text-sidebar-foreground/75 transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground",
            collapsed && "justify-center px-0",
          )}
          activeProps={{ className: "bg-sidebar-accent text-sidebar-foreground font-semibold" }}
        >
          <n.icon className="size-4 shrink-0" /> {!collapsed && <span className="truncate">{n.label}</span>}
        </Link>
      ))}
    </nav>
  );
});

function AdminLayout() {
  const router = useRouter();
  const { adminSession } = Route.useRouteContext();
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState(false);
  const [mfaSetupOpen, setMfaSetupOpen] = useState(false);
  const [panelUnlocked, setPanelUnlocked] = useState(false);
  const unlockedRef = useRef(false);
  const lockAbortRef = useRef<AbortController | null>(null);

  const requiresCodeChallenge =
    adminSession.mfaSupported &&
    (adminSession.mfaRequired ||
      ((adminSession.hasVerifiedMfa || adminSession.mfaPolicyEnforced) && !panelUnlocked));

  const handleCloseSheet = useCallback(() => setOpen(false), []);

  const handleMfaRefresh = useCallback(async () => {
    clearCachedAdminSession();
    // Force a fresh server check so updated MFA factors & AAL2 session take effect immediately
    await verifyAdminSessionFn({ data: { fresh: true } }).catch(() => null);
    await router.invalidate();
  }, [router]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMfaChanged = () => {
      clearCachedAdminSession();
    };
    window.addEventListener("ms-admin-mfa-changed", onMfaChanged);
    return () => window.removeEventListener("ms-admin-mfa-changed", onMfaChanged);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    unlockedRef.current = false;
    const ac = new AbortController();
    lockAbortRef.current = ac;
    clearCachedAdminSession();
    void fetch("/api/admin/panel-lock", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "lock" }),
      signal: ac.signal,
    }).catch(() => {});

    const sendLockBeacon = () => {
      clearCachedAdminSession();
      const body = JSON.stringify({ action: "lock" });
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        const sent = navigator.sendBeacon(
          "/api/admin/panel-lock",
          new Blob([body], { type: "application/json" }),
        );
        if (sent) return;
      }
      void fetch("/api/admin/panel-lock", {
        method: "POST",
        credentials: "include",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body,
      }).catch(() => {});
    };

    window.addEventListener("pagehide", sendLockBeacon);
    return () => {
      ac.abort();
      if (lockAbortRef.current === ac) lockAbortRef.current = null;
      window.removeEventListener("pagehide", sendLockBeacon);
      sendLockBeacon();
    };
  }, []);

  const handleMfaComplete = useCallback(async () => {
    unlockedRef.current = true;
    lockAbortRef.current?.abort();
    setMfaSetupOpen(false);
    setPanelUnlocked(true);
    await handleMfaRefresh();
  }, [handleMfaRefresh]);

  return (
    <div className="flex min-h-[100dvh] w-full overflow-x-clip bg-background">
      <aside
        className={cn(
          "sticky top-0 hidden h-[100dvh] shrink-0 flex-col overflow-y-auto overflow-x-hidden overscroll-y-contain border-r border-sidebar-border bg-sidebar p-4 transition-[width] md:flex",
          collapsed ? "w-16 px-2" : "w-64",
        )}
      >
        <div
          className={cn(
            "mb-8 flex shrink-0 items-center",
            collapsed ? "justify-center" : "justify-between px-2",
          )}
        >
          {!collapsed && <Logo />}
          <button
            onClick={() => setCollapsed((c) => !c)}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="rounded-md p-1.5 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            {collapsed ? (
              <PanelLeftOpen className="size-4" />
            ) : (
              <PanelLeftClose className="size-4" />
            )}
          </button>
        </div>
        <NavLinks collapsed={collapsed} />
        <div className="mt-auto shrink-0 space-y-1 pt-3">
          {adminSession.mfaSupported && !requiresCodeChallenge && (
            <button
              type="button"
              onClick={() => setMfaSetupOpen(true)}
              title={
                adminSession.hasVerifiedMfa
                  ? "Manage or add authenticator apps (2FA Active)"
                  : "Set up Admin 2FA authenticator app"
              }
              className={cn(
                "flex w-full items-center gap-3 rounded-lg px-3 py-2 text-xs transition-colors hover:bg-sidebar-accent",
                adminSession.hasVerifiedMfa ? "text-success" : "text-warning",
                collapsed && "justify-center px-0",
              )}
            >
              <ShieldCheck className="size-4 shrink-0" />
              {!collapsed &&
                (adminSession.hasVerifiedMfa ? "Authenticator Apps" : "Enable Admin 2FA")}
            </button>
          )}
          <Link
            to="/"
            title="Back to site"
            className={cn(
              "flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:text-foreground",
              collapsed && "justify-center px-0",
            )}
          >
            <Home className="size-4" /> {!collapsed && "Back to site"}
          </Link>
        </div>
      </aside>
      <div className="min-w-0 flex-1 overflow-x-clip">
        <header className="sticky top-0 z-40 flex h-14 items-center justify-between gap-2 border-b border-border bg-background/95 px-3 backdrop-blur-md md:hidden">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setOpen(true)}
              aria-label="Open admin menu"
              className="inline-flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-surface text-foreground transition-colors hover:bg-accent active:scale-95"
            >
              <Menu className="size-5" />
            </button>
            <Logo className="min-w-0 shrink" />
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="rounded-md bg-primary/15 px-2 py-1 text-[10px] font-semibold tracking-wider text-primary uppercase">
              Admin
            </span>
            <Link
              to="/"
              aria-label="Back to site"
              title="Back to site"
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Home className="size-4" />
            </Link>
          </div>
        </header>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent
            side="left"
            className="w-72 max-w-[85vw] overflow-y-auto overflow-x-hidden overscroll-y-contain bg-sidebar p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
          >
            <SheetTitle className="sr-only">Admin menu</SheetTitle>
            <div className="mb-5 flex items-center gap-2 px-1 pt-1">
              <Logo className="min-w-0" />
              <span className="rounded-md bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold tracking-wider text-primary uppercase">
                Admin
              </span>
            </div>
            <NavLinks onPick={handleCloseSheet} />
            {adminSession.mfaSupported && !requiresCodeChallenge && (
              <button
                type="button"
                onClick={() => {
                  handleCloseSheet();
                  setMfaSetupOpen(true);
                }}
                className={cn(
                  "mt-3 flex min-h-[42px] w-full items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors hover:bg-sidebar-accent",
                  adminSession.hasVerifiedMfa ? "text-success" : "text-warning",
                )}
              >
                <ShieldCheck className="size-4 shrink-0" />
                {adminSession.hasVerifiedMfa ? "Authenticator Apps" : "Enable Admin 2FA"}
              </button>
            )}
            <Link
              to="/"
              onClick={handleCloseSheet}
              className="mt-2 flex min-h-[42px] items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:text-foreground"
            >
              <Home className="size-4 shrink-0" /> Back to site
            </Link>
          </SheetContent>
        </Sheet>
        <div className="w-full min-w-0 p-3 pb-8 sm:p-4 md:p-8">
          {requiresCodeChallenge ? (
            <Suspense fallback={<Spinner />}>
              <AdminMfaGate
                hasVerifiedMfa={adminSession.hasVerifiedMfa}
                hasRecentEmailOtp={adminSession.hasRecentEmailOtp}
                mfaPolicyEnforced={adminSession.mfaPolicyEnforced}
                adminEmail={adminSession.email}
                onVerified={handleMfaComplete}
              />
            </Suspense>
          ) : (
            <Outlet />
          )}
        </div>
      </div>

      {mfaSetupOpen && (
        <Dialog open={mfaSetupOpen} onOpenChange={setMfaSetupOpen}>
          <DialogContent className="max-h-[90dvh] max-w-md overflow-y-auto border-border bg-background p-0">
            <DialogHeader className="sr-only">
              <DialogTitle>Admin Authenticator Apps</DialogTitle>
            </DialogHeader>
            <Suspense fallback={<Spinner />}>
              <AdminAuthenticatorManager
                mfaPolicyEnforced={adminSession.mfaPolicyEnforced}
                startInEnroll={!adminSession.hasVerifiedMfa}
                onChanged={handleMfaRefresh}
              />
            </Suspense>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
