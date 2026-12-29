import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  useRouterState,
  HeadContent,
  Scripts,
  useMatch,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { getPublicSupabaseRuntimeConfig } from "@/lib/public-config.functions";
import { AuthProvider, useAuth } from "@/hooks/use-auth";
import { MiniPlayerProvider, useMiniPlayer } from "@/hooks/use-mini-player";
import { WatchHistorySyncBridge } from "@/hooks/use-watch-history";
import { SiteHeader } from "@/components/ms/SiteHeader";
import { SiteFooter } from "@/components/ms/SiteFooter";
import { MobileBottomNav } from "@/components/ms/MobileBottomNav";
import { CdnResizingProvider } from "@/components/ms/CdnConfigContext";

const LazyToaster = lazy(() =>
  import("@/components/ui/sonner").then((m) => ({ default: m.Toaster })),
);

const LazyFloatingMiniPlayer = lazy(() =>
  import("@/components/ms/FloatingMiniPlayer").then((m) => ({ default: m.FloatingMiniPlayer })),
);
const LazyPromoWelcomePopup = lazy(() =>
  import("@/components/ms/PromoWelcomePopup").then((m) => ({ default: m.PromoWelcomePopup })),
);
const LazyWhatsAppCommunityPopup = lazy(() =>
  import("@/components/ms/WhatsAppCommunityPopup").then((m) => ({
    default: m.WhatsAppCommunityPopup,
  })),
);

const GOOGLE_FONTS_HREF =
  "https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Manrope:wght@400;500;600;700&display=swap";

import { toCdnAssetUrl } from "@/lib/cdn";
import {
  consumePendingScrollRestore,
  getSavedScrollPosition,
  isBareChromePath,
  markPendingScrollRestore,
  recordBrowseLocation,
  saveScrollPosition,
} from "@/lib/nav-history";
import appCssInline from "../styles.css?inline";
import { isAbortError } from "../lib/error-capture";

// Inline compiled CSS directly into SSR HTML to remove the render-blocking stylesheet request.
// On the client, read the already-injected <style> content so hydration matches cleanly without
// bundling a duplicate copy of the CSS string into client JavaScript.
const INITIAL_INLINE_CSS: string = import.meta.env.SSR
  ? typeof appCssInline === "string"
    ? appCssInline.replace(/<\/style/gi, "<\\/style")
    : ""
  : typeof document !== "undefined"
    ? (document.getElementById("ms-app-css")?.textContent ?? "")
    : "";

function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">Page not found</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          The page you're looking for doesn't exist or has been moved.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}

const CHUNK_RELOAD_KEY = "ms:chunk-reload-at";

function isDynamicImportError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError/i.test(
    msg,
  );
}

function ErrorComponent({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const aborted = isAbortError(error);
  const dynamicImportFailed = isDynamicImportError(error);
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    if (aborted) return;
    if (dynamicImportFailed && typeof window !== "undefined") {
      try {
        const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || "0");
        if (Date.now() - last > 15_000) {
          sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
          setReloading(true);
          window.location.reload();
          return;
        }
      } catch {
        // fall through to error UI
      }
    }
    console.error(error);
  }, [error, aborted, dynamicImportFailed]);

  if (reloading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background px-4">
        <div className="max-w-md text-center">
          <p className="text-sm text-muted-foreground">Refreshing application…</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          This page didn&apos;t load
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {dynamicImportFailed
            ? "A newer version of this page is available. Refresh to load the latest update."
            : "Something went wrong on our end. You can try refreshing or head back home."}
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              if (dynamicImportFailed && typeof window !== "undefined") {
                window.location.reload();
                return;
              }
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            {dynamicImportFailed ? "Refresh page" : "Try again"}
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Go home
          </a>
        </div>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: ({ loaderData }) => {
    const cdnOrigin = loaderData?.bunnyCdnOrigin ?? null;
    const resolvedIcon = toCdnAssetUrl("/favicon.svg", cdnOrigin);

    return {
      // Replace these placeholders with the app's name and description when first building the app.
      // Each content route, / included, must still set its own head(). Never add og:image or
      // twitter:image here: every page without its own would inherit the root's preview image.
      meta: [
        { charSet: "utf-8" },
        { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
        { name: "referrer", content: "no-referrer" },
        {
          httpEquiv: "Content-Security-Policy",
          content: "base-uri 'self'; object-src 'none';",
        },
        { title: "MovieStream — Premium Movie Streaming" },
        { name: "description", content: "Stream premium movies and series in HD. Subscribe in UGX with mobile money." },
        { name: "author", content: "MovieStream" },
        { property: "og:title", content: "MovieStream — Premium Movie Streaming" },
        { property: "og:description", content: "Stream premium movies and series in HD. Subscribe in UGX with mobile money." },
        { property: "og:type", content: "website" },
        { name: "twitter:card", content: "summary_large_image" },
      ],
      links: [
        ...(cdnOrigin
          ? [
              { rel: "preconnect", href: cdnOrigin, crossOrigin: "anonymous" as const },
              { rel: "dns-prefetch", href: cdnOrigin },
            ]
          : []),
        { rel: "icon", href: resolvedIcon, type: "image/svg+xml" },
      ],
    };
  },
  staleTime: Infinity,
  loader: async () => {
    // On client navigations/invalidations, read the SSR-embedded runtime config synchronously (0ms, no HTTP round-trip)
    if (typeof window !== "undefined") {
      const w = window as unknown as {
        __MOVIESTREAM_SUPABASE__?: { url?: string | null; publishableKey?: string | null };
        __MOVIESTREAM_CDN__?: { origin?: string | null; cfImageResizing?: boolean };
      };
      if (w.__MOVIESTREAM_SUPABASE__ || w.__MOVIESTREAM_CDN__) {
        return {
          publicSupabase: {
            url: w.__MOVIESTREAM_SUPABASE__?.url ?? null,
            publishableKey: w.__MOVIESTREAM_SUPABASE__?.publishableKey ?? null,
          },
          bunnyCdnOrigin: w.__MOVIESTREAM_CDN__?.origin ?? null,
          cfImageResizing: Boolean(w.__MOVIESTREAM_CDN__?.cfImageResizing),
        };
      }
    }
    try {
      const publicConfig = await getPublicSupabaseRuntimeConfig();
      return {
        publicSupabase: {
          url: publicConfig.url,
          publishableKey: publicConfig.publishableKey,
        },
        bunnyCdnOrigin: publicConfig.bunnyCdnOrigin ?? null,
        cfImageResizing: Boolean(publicConfig.cfImageResizing),
      };
    } catch {
      return {
        publicSupabase: { url: null, publishableKey: null },
        bunnyCdnOrigin: null,
        cfImageResizing: false,
      };
    }
  },
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function buildCdnBootstrapScript(cdnOrigin: string | null, cfImageResizing: boolean): string {
  const safeCdn = JSON.stringify({ origin: cdnOrigin, cfImageResizing }).replace(/</g, "\\u003c");
  if (!cdnOrigin) {
    return `window.__MOVIESTREAM_CDN__=${safeCdn};`;
  }
  // Automatically falls back to the direct Vercel origin if a Bunny CDN stylesheet or script fails to load
  // without mutating React-hydrated SSR <link>/<script> attributes in place.
  return `window.__MOVIESTREAM_CDN__=${safeCdn};(function(){var c=window.__MOVIESTREAM_CDN__&&window.__MOVIESTREAM_CDN__.origin;if(!c)return;var p=c+"/";var done={};window.addEventListener("error",function(e){var t=e&&e.target;if(!t||!t.tagName)return;if(t.tagName==="LINK"&&t.rel==="stylesheet"&&typeof t.href==="string"&&t.href.indexOf(p)===0&&!done[t.href]){done[t.href]=1;window.__MOVIESTREAM_CDN__.failed=true;var l=document.createElement("link");l.rel="stylesheet";l.href=t.href.slice(c.length);document.head.appendChild(l);}else if(t.tagName==="SCRIPT"&&typeof t.src==="string"&&t.src.indexOf(p)===0&&!done[t.src]){done[t.src]=1;window.__MOVIESTREAM_CDN__.failed=true;var s=document.createElement("script");if(t.type)s.type=t.type;s.async=true;s.src=t.src.slice(c.length);document.head.appendChild(s);}},true);})();`;
}

function RootShell({ children }: { children: ReactNode }) {
  const rootMatch = useMatch({ from: "__root__", shouldThrow: false });
  const maintenanceMatch = useMatch({ from: "/maintenance", shouldThrow: false });
  const isMaintenanceRoute = Boolean(maintenanceMatch);
  const publicSupabase = rootMatch?.loaderData?.publicSupabase;
  const bunnyCdnOrigin = rootMatch?.loaderData?.bunnyCdnOrigin ?? null;
  const cfImageResizing = Boolean(rootMatch?.loaderData?.cfImageResizing);
  const serializedConfig = publicSupabase
    ? JSON.stringify(publicSupabase).replace(/</g, "\\u003c")
    : null;
  const cdnBootstrap = buildCdnBootstrapScript(bunnyCdnOrigin, cfImageResizing);
  const maintenancePathSync = isMaintenanceRoute
    ? 'if(typeof location!=="undefined"&&location.pathname!=="/maintenance"){try{window.history.replaceState(null,"","/maintenance");}catch(e){}}'
    : "";

  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <HeadContent />
        <style
          id="ms-app-css"
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: INITIAL_INLINE_CSS,
          }}
        />
        <script
          dangerouslySetInnerHTML={{
            __html: `${serializedConfig ? `window.__MOVIESTREAM_SUPABASE__=${serializedConfig};` : ""}${cdnBootstrap}${maintenancePathSync}`,
          }}
        />
      </head>
      <body suppressHydrationWarning>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function NavigationProgressBar() {
  const isLoading = useRouterState({ select: (s) => s.isLoading });
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  const active = hydrated && isLoading;

  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none fixed inset-x-0 top-0 z-[100] h-0.5 overflow-hidden transition-opacity duration-150 ${
        active ? "opacity-100" : "opacity-0"
      }`}
    >
      <div className={`h-full w-full origin-left bg-primary ${active ? "animate-nav-bar" : ""}`} />
    </div>
  );
}

const USER_SCOPED_QUERY_KEYS = new Set([
  "continue",
  "subscription",
  "viewing-access",
  "watchlist",
  "watchlist-has",
  "promo-status",
  "is-admin",
  "content-preference",
  "stream",
  "stream-ep",
  "series-history",
  "admin-web-vitals",
]);

function isClientMaintenanceExemptPath(pathname: string): boolean {
  return (
    pathname === "/maintenance" ||
    pathname.startsWith("/maintenance/") ||
    pathname === "/auth" ||
    pathname.startsWith("/auth/") ||
    pathname === "/forgot-password" ||
    pathname === "/reset-password" ||
    pathname === "/admin" ||
    pathname.startsWith("/admin/")
  );
}

function MaintenanceWatcher({ pathname }: { pathname: string }) {
  const router = useRouter();
  const { loading, isAdmin, isAdminLoading, maintenanceEnabled } = useAuth();

  useEffect(() => {
    if (!maintenanceEnabled) return;
    if (loading || isAdminLoading || isAdmin) return;
    if (isClientMaintenanceExemptPath(pathname)) return;
    void router.navigate({ to: "/maintenance", replace: true });
  }, [maintenanceEnabled, loading, isAdminLoading, isAdmin, pathname, router]);

  if (
    !maintenanceEnabled ||
    !isAdmin ||
    pathname.startsWith("/admin") ||
    pathname === "/maintenance" ||
    pathname.startsWith("/maintenance/")
  ) {
    return null;
  }

  return (
    <div className="sticky top-0 z-50 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 bg-destructive/95 px-4 py-1.5 text-center text-xs font-medium text-destructive-foreground backdrop-blur">
      <span>Maintenance Mode is ACTIVE for regular users.</span>
      <Link to="/admin/maintenance" className="underline underline-offset-2 hover:opacity-90">
        Manage Maintenance Mode
      </Link>
    </div>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  const rootData = Route.useLoaderData();
  const router = useRouter();
  const pathname = useRouterState({
    select: (s) => (s.resolvedLocation ?? s.location).pathname,
  });
  const activePathname = useRouterState({
    select: (s) => s.location.pathname,
  });
  const resolvedHref = useRouterState({
    select: (s) => {
      const resolved = s.resolvedLocation ?? s.location;
      return `${resolved.pathname}${resolved.searchStr ?? ""}`;
    },
  });

  useEffect(() => {
    recordBrowseLocation(resolvedHref);

    if (typeof window === "undefined") return;
    // Restore saved scroll position when returning via Back button or browser popstate
    const pendingY = consumePendingScrollRestore(resolvedHref);
    if (pendingY !== null && pendingY > 0) {
      let attempts = 0;
      const tryRestore = () => {
        window.scrollTo({ top: pendingY, behavior: "instant" as ScrollBehavior });
        attempts += 1;
        if (attempts < 6 && Math.abs(window.scrollY - pendingY) > 24) {
          window.setTimeout(tryRestore, 90);
        }
      };
      window.requestAnimationFrame(tryRestore);
    }

    // Track scroll position for browse routes so Back restores exact position
    let scrollTimer: number | undefined;
    const onScroll = () => {
      if (scrollTimer !== undefined) return;
      scrollTimer = window.setTimeout(() => {
        scrollTimer = undefined;
        saveScrollPosition(resolvedHref, window.scrollY);
      }, 180);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (scrollTimer !== undefined) window.clearTimeout(scrollTimer);
      saveScrollPosition(resolvedHref, window.scrollY);
    };
  }, [resolvedHref]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const targetHref = `${window.location.pathname}${window.location.search}`;
      if (getSavedScrollPosition(targetHref) !== null) {
        markPendingScrollRestore(targetHref);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const bare = isBareChromePath(pathname) || isBareChromePath(activePathname);
  const isAdminRoute =
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    activePathname === "/admin" ||
    activePathname.startsWith("/admin/");
  const isMaintenanceRoute =
    pathname === "/maintenance" ||
    pathname.startsWith("/maintenance/") ||
    activePathname === "/maintenance" ||
    activePathname.startsWith("/maintenance/");
  const hideSiteChrome = bare || isAdminRoute;
  const showMobileBottomNav = !hideSiteChrome && !isMaintenanceRoute;

  useEffect(() => {
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    const loadFonts = () => {
      if (typeof document !== "undefined" && !document.querySelector('link[data-ms-fonts="1"]')) {
        const pre1 = document.createElement("link");
        pre1.rel = "preconnect";
        pre1.href = "https://fonts.googleapis.com";
        const pre2 = document.createElement("link");
        pre2.rel = "preconnect";
        pre2.href = "https://fonts.gstatic.com";
        pre2.crossOrigin = "anonymous";
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = GOOGLE_FONTS_HREF;
        link.dataset.msFonts = "1";
        document.head.append(pre1, pre2, link);
      }
    };

    let cancelFonts: () => void;
    if (typeof win.requestIdleCallback === "function") {
      const fontId = win.requestIdleCallback(loadFonts, { timeout: 1200 });
      cancelFonts = () => win.cancelIdleCallback?.(fontId);
    } else {
      const fontId = window.setTimeout(loadFonts, 150);
      cancelFonts = () => window.clearTimeout(fontId);
    }

    const startPerf = () => {
      void import("@/lib/perf-monitor").then((m) => m.initPerformanceMonitor()).catch(() => {});
    };
    let cancelPerf: () => void;
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(startPerf, { timeout: 3000 });
      cancelPerf = () => win.cancelIdleCallback?.(id);
    } else {
      const id = window.setTimeout(startPerf, 2500);
      cancelPerf = () => window.clearTimeout(id);
    }

    return () => {
      cancelFonts();
      cancelPerf();
    };
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <CdnResizingProvider cfImageResizing={Boolean(rootData?.cfImageResizing)}>
      <AuthProvider>
        <AuthQuerySyncBridge queryClient={queryClient} />
        <WatchHistorySyncBridge />
        <MiniPlayerProvider>
          <NavigationProgressBar />
          <MaintenanceWatcher pathname={pathname} />
          {!hideSiteChrome && <SiteHeader />}
          <main className="min-h-screen w-full overflow-x-clip">
            {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
            <Outlet />
          </main>
          {!hideSiteChrome && (
            <div className={showMobileBottomNav ? "pb-[calc(68px+env(safe-area-inset-bottom))] md:pb-0" : ""}>
              <SiteFooter />
            </div>
          )}
          {showMobileBottomNav && <MobileBottomNav />}
          {!hideSiteChrome && <AuthenticatedPopups />}
          <MiniPlayerHost />
          <DeferredToaster />
        </MiniPlayerProvider>
      </AuthProvider>
      </CdnResizingProvider>
    </QueryClientProvider>
  );
}

function AuthQuerySyncBridge({ queryClient }: { queryClient: QueryClient }) {
  const router = useRouter();
  const { user, loading } = useAuth();
  const prevStateRef = useRef<{ initialized: boolean; userId: string | null; updatedAt: string | null }>({
    initialized: false,
    userId: null,
    updatedAt: null,
  });

  useEffect(() => {
    if (loading) return;
    const nextUserId = user?.id ?? null;
    const nextUpdatedAt = user?.updated_at ?? null;
    const prev = prevStateRef.current;

    if (!prev.initialized) {
      prevStateRef.current = { initialized: true, userId: nextUserId, updatedAt: nextUpdatedAt };
      return;
    }

    const changedUser = nextUserId !== prev.userId;
    const updatedUser = Boolean(nextUserId && nextUpdatedAt !== prev.updatedAt);
    prevStateRef.current = { initialized: true, userId: nextUserId, updatedAt: nextUpdatedAt };

    if (!changedUser && !updatedUser) return;

    // Invalidate only user-scoped queries so public homepage/catalog data stays warm and instant
    void queryClient.invalidateQueries({
      predicate: (q) => {
        const head = Array.isArray(q.queryKey) ? q.queryKey[0] : null;
        return typeof head === "string" && USER_SCOPED_QUERY_KEYS.has(head);
      },
    });

    // Avoid interrupting an active redirect/login transition on /auth
    if (typeof window !== "undefined" && window.location.pathname === "/auth") return;
    const timer = window.setTimeout(() => {
      void router.invalidate();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loading, user?.id, user?.updated_at, queryClient, router]);

  return null;
}

function DeferredToaster() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(() => setMounted(true), { timeout: 1500 });
      return () => win.cancelIdleCallback?.(id);
    }
    const id = window.setTimeout(() => setMounted(true), 400);
    return () => window.clearTimeout(id);
  }, []);
  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <LazyToaster richColors position="top-center" />
    </Suspense>
  );
}

function AuthenticatedPopups() {
  const { user, loading } = useAuth();
  if (loading || !user) return null;
  return (
    <Suspense fallback={null}>
      <LazyWhatsAppCommunityPopup />
      <LazyPromoWelcomePopup />
    </Suspense>
  );
}

function MiniPlayerHost() {
  const { session } = useMiniPlayer();
  if (!session) return null;
  return (
    <Suspense fallback={null}>
      <LazyFloatingMiniPlayer />
    </Suspense>
  );
}
