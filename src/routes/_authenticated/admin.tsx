import { createFileRoute, Link, Outlet, redirect, useRouter } from "@tanstack/react-router";
import { lazy, memo, Suspense, useCallback, useEffect, useState } from "react";
import {
  BarChart3,
  Clapperboard,
  CloudUpload,
  CreditCard,
  FolderTree,
  Gauge,
  Gift,
  HardDriveUpload,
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
  Tv,
  Users,
  Wrench,
} from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { verifyAdminSessionFn } from "@/lib/admin.functions";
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

type AdminSessionResult = Awaited<ReturnType<typeof verifyAdminSessionFn>>;
const ADMIN_SESSION_CACHE_TTL_MS = 60_000;
let cachedAdminSession: { userId: string; data: AdminSessionResult; expiresAt: number } | null =
  null;

function clearCachedAdminSession() {
  cachedAdminSession = null;
}

export const Route = createFileRoute("/_authenticated/admin")({
  beforeLoad: async ({ context }) => {
    try {
      const currentUserId = context.userId;
      const now = Date.now();
      let adminSession: AdminSessionResult;

      if (
        cachedAdminSession &&
        cachedAdminSession.userId === currentUserId &&
        cachedAdminSession.expiresAt > now &&
        !cachedAdminSession.data.mfaRequired
      ) {
        adminSession = cachedAdminSession.data;
      } else {
        adminSession = await verifyAdminSessionFn();
        if (adminSession.isAdmin) {
          cachedAdminSession = {
            userId: currentUserId,
            data: adminSession,
            expiresAt: now + ADMIN_SESSION_CACHE_TTL_MS,
          };
        } else {
          clearCachedAdminSession();
        }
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
      if (err && typeof err === "object" && "to" in err) throw err;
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
  { to: "/admin/ad-blocker", label: "Ad Blocker", icon: ShieldCheck },
  { to: "/admin/security", label: "Security Events", icon: ShieldAlert },
  { to: "/admin/performance", label: "Web Vitals", icon: Gauge },
  { to: "/admin/movies", label: "Movies", icon: Clapperboard },
  { to: "/admin/series", label: "Series & episodes", icon: ListVideo },
  { to: "/admin/categories", label: "Genres & categories", icon: FolderTree },
  { to: "/admin/users", label: "Users", icon: Users },
  { to: "/admin/whatsapp-welcome", label: "WhatsApp Welcome", icon: MessageCircle },
  { to: "/admin/payments", label: "Payments", icon: CreditCard },
  { to: "/admin/plans", label: "Plans", icon: Tags },
  { to: "/admin/promo-codes", label: "Promo Codes", icon: Ticket },
  { to: "/admin/referrals", label: "Referral Management", icon: Gift },
  { to: "/admin/devices", label: "Device Management", icon: MonitorSmartphone },
  { to: "/admin/munowatch", label: "Munowatch Auto-Sync", icon: Radio },
  { to: "/admin/bunny-mirror", label: "Bunny Stream Mirror", icon: CloudUpload },
  { to: "/admin/backblaze-mirror", label: "Backblaze B2 Backup", icon: HardDriveUpload },
  { to: "/admin/rivestream", label: "RiveStream Provider", icon: Tv },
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
            "flex min-h-[40px] items-center gap-3 rounded-lg px-3 py-2 text-sm text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground",
            collapsed && "justify-center px-0",
          )}
          activeProps={{ className: "bg-sidebar-accent text-sidebar-foreground font-semibold" }}
        >
          <n.icon className="size-4 shrink-0" /> {!collapsed && n.label}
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

  const handleMfaComplete = useCallback(async () => {
    setMfaSetupOpen(false);
    await handleMfaRefresh();
  }, [handleMfaRefresh]);

  return (
    <div className="flex min-h-[100dvh] w-full overflow-x-clip">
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
          {adminSession.mfaSupported && !adminSession.mfaRequired && (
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
        <div className="sticky top-0 z-30 flex items-center gap-3 border-b border-border bg-background/95 px-3 py-2.5 backdrop-blur md:hidden">
          <button
            onClick={() => setOpen(true)}
            aria-label="Open admin menu"
            className="inline-flex size-10 shrink-0 items-center justify-center rounded-md hover:bg-accent"
          >
            <Menu className="size-5" />
          </button>
          <Logo />
        </div>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent
            side="left"
            className="w-72 max-w-[85vw] overflow-y-auto overflow-x-hidden overscroll-y-contain bg-sidebar p-4"
          >
            <SheetTitle className="sr-only">Admin menu</SheetTitle>
            <Logo className="mb-6 px-2" />
            <NavLinks onPick={handleCloseSheet} />
            {adminSession.mfaSupported && !adminSession.mfaRequired && (
              <button
                type="button"
                onClick={() => {
                  handleCloseSheet();
                  setMfaSetupOpen(true);
                }}
                className={cn(
                  "mt-3 flex min-h-[40px] w-full items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors hover:bg-sidebar-accent",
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
              className="mt-2 flex min-h-[40px] items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:text-foreground"
            >
              <Home className="size-4 shrink-0" /> Back to site
            </Link>
          </SheetContent>
        </Sheet>
        <div className="p-3 sm:p-4 md:p-8">
          {adminSession.mfaRequired ? (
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
