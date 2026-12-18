import { Link, useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useMemo, useState, type ComponentType } from "react";
import {
  ArrowLeftRight,
  Clapperboard,
  Film,
  FolderTree,
  Gift,
  Globe2,
  Home,
  Languages,
  Layers,
  LayoutDashboard,
  ListVideo,
  Loader2,
  LogOut,
  Menu,
  MonitorSmartphone,
  PlayCircle,
  Search,
  Settings,
  Shield,
  Tags,
  Trophy,
  User,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Logo } from "./Logo";
import { GlobalSearchBar } from "./GlobalSearchBar";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTrigger, SheetTitle } from "@/components/ui/sheet";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuLabel,
} from "@/components/ui/dropdown-menu";
import { useAuth } from "@/hooks/use-auth";
import { PremiumCrown, usePremium } from "./Premium";
import { supabase } from "@/integrations/supabase/client";
import { revokeCurrentDeviceOnLogoutFn } from "@/lib/devices.functions";
import { getOrCreateWebDeviceId } from "@/lib/web-device-id";
import { withAuthTimeout } from "@/lib/auth-guard";
import {
  CATALOGUE_PROVIDERS,
  PROVIDER_SCOPED_QUERY_KEYS,
  isNonTranslatedOnlyPath,
  isTranslatedOnlyPath,
  type ContentPreference,
} from "@/lib/content-preference";
import { cn } from "@/lib/utils";

type NavItem = {
  key: string;
  to: string;
  search?: Record<string, string>;
  label: string;
  icon: ComponentType<{ className?: string }>;
  exact?: boolean;
};

const TRANSLATED_NAV: NavItem[] = [
  { key: "home", to: "/", label: "Home", icon: Home, exact: true },
  { key: "movies", to: "/movies", label: "Movies", icon: Clapperboard },
  { key: "series", to: "/series", label: "Series", icon: ListVideo },
  { key: "categories", to: "/categories", label: "Categories", icon: FolderTree },
  { key: "vidsrc", to: "/vidsrc", label: "Cinema HD", icon: PlayCircle },
  { key: "scrphd", to: "/scrphd", label: "Scrp HD", icon: Layers },
  { key: "plans", to: "/plans", label: "Plans", icon: Tags },
];

const NON_TRANSLATED_NAV: NavItem[] = [
  { key: "home", to: "/", label: "Home", icon: Home, exact: true },
  {
    key: "movies",
    to: "/originals",
    search: { view: "browse", type: "movie" },
    label: "Movies",
    icon: Clapperboard,
  },
  {
    key: "series",
    to: "/originals",
    search: { view: "browse", type: "tv" },
    label: "Series",
    icon: ListVideo,
  },
  { key: "nollywood", to: "/nollywood", label: "Nollywood", icon: Film },
  { key: "sports", to: "/sports", label: "Sports", icon: Trophy },
  { key: "vidsrc", to: "/vidsrc", label: "Cinema HD", icon: PlayCircle },
  { key: "scrphd", to: "/scrphd", label: "Scrp HD", icon: Layers },
  { key: "plans", to: "/plans", label: "Plans", icon: Tags },
];

export function SiteHeader() {
  const [scrolled, setScrolled] = useState(false);
  const { user, isAdmin, contentPreference, setContentPreference } = useAuth();
  const premium = usePremium();
  const [menuOpen, setMenuOpen] = useState(false);
  const [switchingCatalogue, setSwitchingCatalogue] = useState(false);
  const close = () => setMenuOpen(false);
  const navigate = useNavigate();
  const router = useRouter();
  const pathname = useRouterState({
    select: (s) => (s.resolvedLocation ?? s.location).pathname,
  });
  const qc = useQueryClient();
  const revokeDeviceFn = useServerFn(revokeCurrentDeviceOnLogoutFn);

  const navItems = useMemo<NavItem[]>(() => {
    if (user && contentPreference === "non_translated") {
      return NON_TRANSLATED_NAV;
    }
    return TRANSLATED_NAV;
  }, [user, contentPreference]);

  const effectivePreference: ContentPreference =
    contentPreference === "non_translated" ? "non_translated" : "translated";
  const activeProviderMeta = user ? CATALOGUE_PROVIDERS[effectivePreference] : null;
  const targetPreference: ContentPreference | null = user
    ? effectivePreference === "translated"
      ? "non_translated"
      : "translated"
    : null;

  async function handleQuickSwitchCatalogue() {
    if (!targetPreference || switchingCatalogue) return;
    setSwitchingCatalogue(true);
    try {
      const ok = await setContentPreference(targetPreference);
      if (!ok) return;
      const nextMeta = CATALOGUE_PROVIDERS[targetPreference];
      const onIncompatibleRoute =
        (targetPreference === "translated" && isNonTranslatedOnlyPath(pathname)) ||
        (targetPreference === "non_translated" && isTranslatedOnlyPath(pathname));
      if (onIncompatibleRoute) {
        await navigate({ to: "/", replace: true });
      }
      await router.invalidate();
      toast.success(`Switched to ${nextMeta.title}.`);
    } finally {
      setSwitchingCatalogue(false);
    }
  }

  useEffect(() => {
    const on = () => {
      const next = window.scrollY > 20;
      setScrolled((prev) => (prev === next ? prev : next));
    };
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);

  async function signOut() {
    try {
      const deviceId = await getOrCreateWebDeviceId();
      await withAuthTimeout(revokeDeviceFn({ data: { deviceId } }).catch(() => null), 2500, null);
    } catch {
      // ignore
    }
    const userKeys = new Set([
      "continue",
      "profile",
      "payments",
      "history",
      "watchlist",
      "watchlist-has",
      "subscription",
      "promo-status",
      "viewing-access",
      "is-admin",
      "content-preference",
      "stream",
      "stream-ep",
      "series-history",
      "my-devices",
      "my-referral-summary",
      ...PROVIDER_SCOPED_QUERY_KEYS,
    ]);
    qc.removeQueries({
      predicate: (q) =>
        Array.isArray(q.queryKey) && typeof q.queryKey[0] === "string" && userKeys.has(q.queryKey[0]),
    });
    await withAuthTimeout(supabase.auth.signOut().catch(() => null), 3000, null);
    void navigate({ to: "/auth", replace: true });
  }

  return (
    <header
      className={cn(
        "fixed inset-x-0 top-0 z-50 transition-colors duration-200",
        scrolled
          ? "border-b border-border bg-background/95 md:backdrop-blur-sm"
          : "bg-gradient-to-b from-background/95 to-transparent",
      )}
    >
      <div className="mx-auto flex h-16 max-w-[1600px] items-center gap-2 px-3 sm:gap-3 sm:px-4 md:px-6 xl:gap-5 xl:px-8">
        <Logo className="shrink-0" />
        <nav
          className="hidden min-w-0 items-center gap-0.5 lg:flex xl:gap-1"
          aria-label="Main navigation"
        >
          {navItems.map((n) => (
            <Link
              key={n.key}
              to={n.to}
              {...(n.search ? { search: n.search } : {})}
              activeOptions={{ exact: Boolean(n.exact), includeSearch: Boolean(n.search) }}
              className="whitespace-nowrap rounded-md px-2 py-2 text-sm text-muted-foreground transition-colors hover:text-foreground xl:px-3"
              activeProps={{ className: "text-foreground font-semibold" }}
            >
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
          {targetPreference && (
            <button
              type="button"
              disabled={switchingCatalogue}
              onClick={() => void handleQuickSwitchCatalogue()}
              aria-label={
                targetPreference === "translated"
                  ? "Switch to Translated Movies"
                  : "Switch to Non-Translated Movies"
              }
              title={
                targetPreference === "translated"
                  ? "Switch to Translated Movies"
                  : "Switch to Non-Translated Movies"
              }
              className={cn(
                "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-primary/40 bg-primary/15 px-2 text-[11px] font-semibold whitespace-nowrap text-foreground transition-colors hover:border-primary hover:bg-primary/25 disabled:cursor-not-allowed disabled:opacity-60 sm:h-9 sm:gap-1.5 sm:px-3 sm:text-xs",
                !switchingCatalogue && "animate-switch-blink hover:[animation-play-state:paused]",
              )}
            >
              {switchingCatalogue ? (
                <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
              ) : (
                <ArrowLeftRight className="size-3.5 shrink-0 text-primary" />
              )}
              <span>
                <span className="hidden sm:inline lg:hidden xl:inline">Switch to </span>
                {targetPreference === "translated" ? "Translated" : "Non-Translated"}
              </span>
            </button>
          )}
          <GlobalSearchBar />
          {user ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="glass"
                  size="icon"
                  aria-label="Account menu"
                  title="Profile"
                  className="relative inline-flex size-9 shrink-0 rounded-full border border-border/80 bg-surface/90 text-foreground hover:border-primary/60 hover:bg-accent sm:size-10 [&_svg]:size-5"
                >
                  <User className="size-5" />
                  {premium && <PremiumCrown className="absolute -right-1 -top-1.5 text-sm" />}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuLabel className="space-y-1">
                  <div className="flex items-center gap-1.5 truncate">
                    {premium && <PremiumCrown />}
                    <span className="truncate">{user.email}</span>
                  </div>
                  {activeProviderMeta && (
                    <div className="flex items-center gap-1.5 text-[11px] font-medium text-primary">
                      {effectivePreference === "translated" ? (
                        <Languages className="size-3 shrink-0" />
                      ) : (
                        <Globe2 className="size-3 shrink-0" />
                      )}
                      <span className="truncate">{activeProviderMeta.title}</span>
                    </div>
                  )}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => navigate({ to: "/account" })}>
                  <LayoutDashboard className="mr-2 size-4" /> My account
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => navigate({ to: "/account", search: { tab: "settings" } })}
                >
                  <Settings className="mr-2 size-4 text-primary" /> Catalogue Settings
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => navigate({ to: "/account", search: { tab: "referrals" } })}
                >
                  <Gift className="mr-2 size-4 text-primary" /> Refer &amp; Earn
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => navigate({ to: "/account", search: { tab: "devices" } })}
                >
                  <MonitorSmartphone className="mr-2 size-4" /> My Devices
                </DropdownMenuItem>
                {isAdmin && (
                  <DropdownMenuItem onClick={() => navigate({ to: "/admin" })}>
                    <Shield className="mr-2 size-4" /> Admin dashboard
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={signOut}>
                  <LogOut className="mr-2 size-4" /> Log out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Button asChild variant="hero" size="sm" className="hidden shrink-0 sm:inline-flex">
              <Link to="/auth" activeOptions={{ includeSearch: false }} activeProps={{ className: "" }}>
                <User className="size-4" />
                Login
              </Link>
            </Button>
          )}
          <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
            <SheetTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="size-9 sm:size-10 lg:hidden"
                aria-label="Open menu"
              >
                <Menu className="size-5" />
              </Button>
            </SheetTrigger>
            <SheetContent side="right" className="flex w-72 max-w-[85vw] flex-col p-5">
              <SheetTitle className="sr-only">Navigation menu</SheetTitle>
              <div className="mb-4 border-b border-border pb-4 pr-8">
                <Logo />
                {user && (
                  <p className="mt-2 flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                    {premium && <PremiumCrown />}
                    <span className="truncate">{user.email}</span>
                  </p>
                )}
                {activeProviderMeta && (
                  <p className="mt-1.5 flex items-center gap-1.5 text-[11px] font-medium text-primary">
                    {effectivePreference === "translated" ? (
                      <Languages className="size-3 shrink-0" />
                    ) : (
                      <Globe2 className="size-3 shrink-0" />
                    )}
                    <span className="truncate">{activeProviderMeta.title}</span>
                  </p>
                )}
              </div>
              <nav
                className="flex flex-1 flex-col gap-1 overflow-y-auto"
                aria-label="Mobile navigation"
              >
                {navItems.map((n) => (
                  <Link
                    onClick={close}
                    key={n.key}
                    to={n.to}
                    {...(n.search ? { search: n.search } : {})}
                    activeOptions={{ exact: Boolean(n.exact), includeSearch: Boolean(n.search) }}
                    className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    activeProps={{ className: "bg-accent text-foreground font-semibold" }}
                  >
                    <n.icon className="size-4 shrink-0" />
                    {n.label}
                  </Link>
                ))}
                <Link
                  onClick={close}
                  to="/search"
                  search={{}}
                  className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  activeProps={{ className: "bg-accent text-foreground font-semibold" }}
                >
                  <Search className="size-4 shrink-0" />
                  Search
                </Link>
                {user && (
                  <>
                    <div className="my-2 border-t border-border" />
                    <Link
                      onClick={close}
                      to="/account"
                      className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      activeProps={{ className: "bg-accent text-foreground font-semibold" }}
                    >
                      <LayoutDashboard className="size-4 shrink-0" />
                      My account
                    </Link>
                    <Link
                      onClick={close}
                      to="/account"
                      search={{ tab: "settings" }}
                      className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <Settings className="size-4 shrink-0 text-primary" />
                      Catalogue Settings
                    </Link>
                    <Link
                      onClick={close}
                      to="/account"
                      search={{ tab: "referrals" }}
                      className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <Gift className="size-4 shrink-0 text-primary" />
                      Refer &amp; Earn
                    </Link>
                    <Link
                      onClick={close}
                      to="/account"
                      search={{ tab: "devices" }}
                      className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <MonitorSmartphone className="size-4 shrink-0" />
                      My Devices
                    </Link>
                    {isAdmin && (
                      <Link
                        onClick={close}
                        to="/admin"
                        className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2.5 text-base font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        activeProps={{ className: "bg-accent text-foreground font-semibold" }}
                      >
                        <Shield className="size-4 shrink-0" />
                        Admin dashboard
                      </Link>
                    )}
                  </>
                )}
              </nav>
              <div className="mt-4 border-t border-border pt-4">
                {user ? (
                  <Button
                    type="button"
                    variant="secondary"
                    className="min-h-[44px] w-full justify-center"
                    onClick={() => {
                      close();
                      void signOut();
                    }}
                  >
                    <LogOut className="size-4" /> Log out
                  </Button>
                ) : (
                  <Button asChild variant="hero" className="min-h-[44px] w-full">
                    <Link onClick={close} to="/auth">
                      Login / Register
                    </Link>
                  </Button>
                )}
              </div>
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </header>
  );
}
