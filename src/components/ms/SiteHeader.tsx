import { Link, useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  ArrowLeftRight,
  Clapperboard,
  Film,
  FolderTree,
  Home,
  ListVideo,
  Loader2,
  Menu,
  Search,
  Tags,
  Trophy,
  User,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Logo } from "./Logo";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { PremiumCrown, usePremium } from "./Premium";
import { supabase } from "@/integrations/supabase/client";
import { getOrCreateWebDeviceId } from "@/lib/web-device-id";
import { withAuthTimeout } from "@/lib/auth-guard";
import { clearUserLocalWatchHistory } from "@/lib/watch-history";
import {
  CATALOGUE_PROVIDERS,
  PROVIDER_SCOPED_QUERY_KEYS,
  isNonTranslatedOnlyPath,
  isTranslatedOnlyPath,
  type ContentPreference,
} from "@/lib/content-preference";
import { cn } from "@/lib/utils";
import type { HeaderNavItem } from "./SiteHeaderMenu";

const LazyGlobalSearchBar = lazy(() =>
  import("./GlobalSearchBar").then((m) => ({ default: m.GlobalSearchBar })),
);
const LazySiteHeaderMenu = lazy(() =>
  import("./SiteHeaderMenu").then((m) => ({ default: m.SiteHeaderMenu })),
);
const LazySiteHeaderAccountMenu = lazy(() =>
  import("./SiteHeaderAccountMenu").then((m) => ({ default: m.SiteHeaderAccountMenu })),
);

const TRANSLATED_NAV: HeaderNavItem[] = [
  { key: "home", to: "/", label: "Home", icon: Home, exact: true },
  { key: "movies", to: "/movies", label: "Movies", icon: Clapperboard },
  { key: "series", to: "/series", label: "Series", icon: ListVideo },
  { key: "categories", to: "/categories", label: "Categories", icon: FolderTree },
  { key: "plans", to: "/plans", label: "Subscriptions", icon: Tags },
];

const NON_TRANSLATED_NAV: HeaderNavItem[] = [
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
  { key: "plans", to: "/plans", label: "Subscriptions", icon: Tags },
];

function DeferredGlobalSearchBar({ placeholderText }: { placeholderText: string }) {
  const navigate = useNavigate();
  const [activated, setActivated] = useState(false);
  const [seedQuery, setSeedQuery] = useState("");
  const [openDesktop, setOpenDesktop] = useState(false);
  const [openMobile, setOpenMobile] = useState(false);

  // Support `/` keyboard shortcut immediately before the full search chunk is loaded
  useEffect(() => {
    if (activated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== "/" ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        document.activeElement instanceof HTMLInputElement ||
        document.activeElement instanceof HTMLTextAreaElement ||
        document.activeElement instanceof HTMLSelectElement ||
        (document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      if (window.innerWidth < 768) {
        setOpenMobile(true);
      } else {
        setOpenDesktop(true);
      }
      setActivated(true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activated]);

  const submitFallback = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = seedQuery.trim();
    void navigate({ to: "/search", search: trimmed ? { q: trimmed } : {} });
  };

  const fallbackUi = (
    <div className="relative flex items-center">
      <form
        onSubmit={submitFallback}
        className="relative hidden md:block"
        role="search"
        aria-label="Search movies and series"
        data-form-type="other"
        suppressHydrationWarning
      >
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <input
          type="search"
          value={seedQuery}
          onFocus={() => {
            setOpenDesktop(true);
            setActivated(true);
          }}
          onPointerEnter={() => {
            void import("./GlobalSearchBar").catch(() => {});
          }}
          onChange={(e) => {
            setSeedQuery(e.target.value);
            setOpenDesktop(true);
            setActivated(true);
          }}
          placeholder={placeholderText}
          aria-label="Search movies and series"
          autoComplete="off"
          data-lpignore="true"
          data-1p-ignore="true"
          data-bwignore="true"
          data-form-type="other"
          suppressHydrationWarning
          className="h-9 w-40 rounded-lg border border-border/80 bg-surface/90 pl-9 pr-8 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-[width,border-color] duration-200 focus:border-primary/70 focus:ring-1 focus:ring-primary/40 lg:w-44 xl:w-60"
        />
      </form>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Search movies and series"
        aria-expanded={false}
        className="size-9 sm:size-10 md:hidden"
        onPointerEnter={() => {
          void import("./GlobalSearchBar").catch(() => {});
        }}
        onClick={() => {
          setOpenMobile(true);
          setActivated(true);
        }}
      >
        <Search className="size-5" />
      </Button>
    </div>
  );

  if (!activated) return fallbackUi;

  return (
    <Suspense fallback={fallbackUi}>
      <LazyGlobalSearchBar
        initialQuery={seedQuery}
        initialOpen={openDesktop}
        initialMobileOpen={openMobile}
        autoFocusDesktop={openDesktop}
      />
    </Suspense>
  );
}

export function SiteHeader() {
  const [scrolled, setScrolled] = useState(false);
  const { user, isAdmin, contentPreference, setContentPreference } = useAuth();
  const premium = usePremium();
  const [menuMounted, setMenuMounted] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [switchingCatalogue, setSwitchingCatalogue] = useState(false);
  const navigate = useNavigate();
  const router = useRouter();
  const pathname = useRouterState({
    select: (s) => (s.resolvedLocation ?? s.location).pathname,
  });
  const qc = useQueryClient();

  const navItems = useMemo<HeaderNavItem[]>(() => {
    if (user && contentPreference === "non_translated") {
      return NON_TRANSLATED_NAV;
    }
    return TRANSLATED_NAV;
  }, [user, contentPreference]);

  const effectivePreference: ContentPreference =
    contentPreference === "non_translated" ? "non_translated" : "translated";
  const isNonTranslated = Boolean(user && effectivePreference === "non_translated");
  const activeProviderTitle = user ? CATALOGUE_PROVIDERS[effectivePreference].title : null;
  const targetPreference: ContentPreference | null = user
    ? effectivePreference === "translated"
      ? "non_translated"
      : "translated"
    : null;
  const searchPlaceholder = isNonTranslated
    ? "Search movies, series, Nollywood..."
    : "Search movies, series, VJs...";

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
      const [deviceId, { revokeCurrentDeviceOnLogoutFn }] = await Promise.all([
        getOrCreateWebDeviceId(),
        import("@/lib/devices.functions"),
      ]);
      await withAuthTimeout(
        revokeCurrentDeviceOnLogoutFn({ data: { deviceId } }).catch(() => null),
        2500,
        null,
      );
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
    clearUserLocalWatchHistory(user?.id ?? null);
    qc.removeQueries({
      predicate: (q) =>
        Array.isArray(q.queryKey) && typeof q.queryKey[0] === "string" && userKeys.has(q.queryKey[0]),
    });
    await withAuthTimeout(supabase.auth.signOut().catch(() => null), 3000, null);
    void navigate({ to: "/auth", replace: true });
  }

  const accountFallbackButton = (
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
  );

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
                "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-primary/50 bg-primary/15 px-2 text-[11px] font-semibold whitespace-nowrap text-foreground transition-colors hover:border-primary hover:bg-primary/25 disabled:cursor-not-allowed disabled:opacity-60 sm:h-9 sm:gap-1.5 sm:px-3 sm:text-xs",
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
          <DeferredGlobalSearchBar placeholderText={searchPlaceholder} />
          {user ? (
            <Suspense fallback={accountFallbackButton}>
              <LazySiteHeaderAccountMenu
                user={user}
                isAdmin={isAdmin}
                premium={premium}
                effectivePreference={effectivePreference}
                activeProviderTitle={activeProviderTitle}
                onSignOut={() => void signOut()}
              />
            </Suspense>
          ) : (
            <Button asChild variant="hero" size="sm" className="hidden shrink-0 sm:inline-flex">
              <Link to="/auth" activeOptions={{ includeSearch: false }} activeProps={{ className: "" }}>
                <User className="size-4" />
                Login
              </Link>
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="size-9 sm:size-10 lg:hidden"
            aria-label="Open menu"
            aria-expanded={menuOpen}
            onPointerEnter={() => {
              void import("./SiteHeaderMenu").catch(() => {});
            }}
            onClick={() => {
              setMenuMounted(true);
              setMenuOpen(true);
            }}
          >
            <Menu className="size-5" />
          </Button>
          {menuMounted && (
            <Suspense fallback={null}>
              <LazySiteHeaderMenu
                open={menuOpen}
                onOpenChange={setMenuOpen}
                navItems={navItems}
                user={user}
                isAdmin={isAdmin}
                premium={premium}
                effectivePreference={effectivePreference}
                activeProviderTitle={activeProviderTitle}
                onSignOut={() => void signOut()}
              />
            </Suspense>
          )}
        </div>
      </div>
    </header>
  );
}
