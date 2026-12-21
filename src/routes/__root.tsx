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
import { useEffect, useState, type ReactNode } from "react";
import { getPublicSupabaseRuntimeConfig } from "@/lib/public-config.functions";
import { Toaster } from "@/components/ui/sonner";
import { AuthProvider, useAuth } from "@/hooks/use-auth";
import { MiniPlayerProvider } from "@/hooks/use-mini-player";
import { SiteHeader } from "@/components/ms/SiteHeader";
import { SiteFooter } from "@/components/ms/SiteFooter";
import { FloatingMiniPlayer } from "@/components/ms/FloatingMiniPlayer";
import { PromoWelcomePopup } from "@/components/ms/PromoWelcomePopup";
import { WhatsAppCommunityPopup } from "@/components/ms/WhatsAppCommunityPopup";
import { supabase } from "@/integrations/supabase/client";

import { toCdnAssetUrl } from "@/lib/cdn";
import {
  applyAdminAdShieldConfig,
  incrementAdShieldBlockedCount,
  recordAdShieldBlock,
  useAdShieldState,
} from "@/lib/ad-shield-store";
import { installSiteAdBlocker } from "@/lib/site-ad-blocker";
import { isBareChromePath, recordBrowseLocation } from "@/lib/nav-history";
import appCss from "../styles.css?url";
import { isAbortError } from "../lib/error-capture";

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
    const resolvedCss = toCdnAssetUrl(appCss, cdnOrigin);
    const resolvedIcon = toCdnAssetUrl("/favicon.svg", cdnOrigin);
    const cssOnCdn = Boolean(cdnOrigin && resolvedCss.startsWith(`${cdnOrigin}/`));

    return {
      // Replace these placeholders with the app's name and description when first building the app.
      // Each content route, / included, must still set its own head(). Never add og:image or
      // twitter:image here: every page without its own would inherit the root's preview image.
      meta: [
        { charSet: "utf-8" },
        { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
        { name: "referrer", content: "strict-origin-when-cross-origin" },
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
        {
          rel: "stylesheet",
          href: resolvedCss,
          ...(cssOnCdn ? { crossOrigin: "anonymous" as const } : {}),
        },
        { rel: "icon", href: resolvedIcon, type: "image/svg+xml" },
        { rel: "preconnect", href: "https://fonts.googleapis.com" },
        { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
        {
          rel: "stylesheet",
          href: "https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Manrope:wght@400;500;600;700;800&display=swap",
        },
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
  const { loading, isAdmin, isAdminLoading } = useAuth();
  const [maintenanceEnabled, setMaintenanceEnabled] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (typeof process !== "undefined" && process.env["VITEST"]) return;
    let active = true;

    const pollStatus = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 3_000);
      try {
        const res = await fetch("/api/maintenance/status", {
          method: "GET",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: ctrl.signal,
        });
        if (!res.ok || !active) return;
        const json = (await res.json()) as { maintenance_enabled?: boolean };
        if (active && typeof json.maintenance_enabled === "boolean") {
          setMaintenanceEnabled(json.maintenance_enabled);
        }
      } catch {
        // Ignore transient network errors
      } finally {
        window.clearTimeout(timer);
      }
    };

    void pollStatus();
    const interval = window.setInterval(() => {
      void pollStatus();
    }, 45_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [pathname]);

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

function SiteAdBlockerHost() {
  const { enabled } = useAdShieldState();

  useEffect(() => {
    let active = true;
    const syncGlobalPolicy = async () => {
      try {
        const res = await fetch("/api/public/ad-blocker-config", { cache: "no-store" });
        if (!res.ok || !active) return;
        const data = (await res.json()) as {
          enabled?: boolean;
          protectionLevel?: "strict" | "standard";
          categories?: {
            ads?: boolean;
            popups?: boolean;
            trackers?: boolean;
            clickShield?: boolean;
            cosmetic?: boolean;
          };
          customBlockedDomains?: string[];
          customAllowedDomains?: string[];
        };
        if (active && data && typeof data === "object") {
          applyAdminAdShieldConfig({
            enabled: typeof data.enabled === "boolean" ? data.enabled : true,
            protectionLevel: data.protectionLevel === "standard" ? "standard" : "strict",
            categories: {
              ads: data.categories?.ads !== false,
              popups: data.categories?.popups !== false,
              trackers: data.categories?.trackers !== false,
              clickShield: data.categories?.clickShield !== false,
              cosmetic: data.categories?.cosmetic !== false,
            },
            customBlockedDomains: Array.isArray(data.customBlockedDomains)
              ? data.customBlockedDomains
              : [],
            customAllowedDomains: Array.isArray(data.customAllowedDomains)
              ? data.customAllowedDomains
              : [],
          });
        }
      } catch {
        // Keep current policy on transient network error
      }
    };

    void syncGlobalPolicy();
    const interval = window.setInterval(() => void syncGlobalPolicy(), 60_000);
    const onFocus = () => void syncGlobalPolicy();
    window.addEventListener("focus", onFocus);

    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    return installSiteAdBlocker((detail) => {
      if (detail) {
        recordAdShieldBlock(detail);
      } else {
        incrementAdShieldBlockedCount();
      }
    });
  }, [enabled]);

  return null;
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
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
  }, [resolvedHref]);

  const bare = isBareChromePath(pathname) || isBareChromePath(activePathname);

  useEffect(() => {
    void import("@/lib/perf-monitor").then((m) => m.initPerformanceMonitor()).catch(() => {});
    let previousUserId: string | null = null;
    void supabase.auth
      .getSession()
      .then(({ data }) => {
        previousUserId = data.session?.user?.id ?? null;
      })
      .catch(() => {});

    const { data } = supabase.auth.onAuthStateChange((event, nextSession) => {
      if (event !== "SIGNED_IN" && event !== "SIGNED_OUT" && event !== "USER_UPDATED") return;
      const nextUserId = nextSession?.user?.id ?? null;
      const changedUser = nextUserId !== previousUserId;
      previousUserId = nextUserId;

      // Ignore redundant SIGNED_OUT events when no user was signed in (prevents navigation deadlocks)
      if (event === "SIGNED_OUT" && !changedUser) return;

      // Invalidate only user-scoped queries so public homepage/catalog data stays warm and instant
      void queryClient.invalidateQueries({
        predicate: (q) => {
          const head = Array.isArray(q.queryKey) ? q.queryKey[0] : null;
          return typeof head === "string" && USER_SCOPED_QUERY_KEYS.has(head);
        },
      });

      // Avoid interrupting an active redirect/login transition on /auth
      if (typeof window !== "undefined" && window.location.pathname === "/auth") return;
      if (changedUser || event === "USER_UPDATED") {
        window.setTimeout(() => {
          void router.invalidate();
        }, 0);
      }
    });
    return () => data.subscription.unsubscribe();
  }, [router, queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <MiniPlayerProvider>
          <SiteAdBlockerHost />
          <NavigationProgressBar />
          <MaintenanceWatcher pathname={pathname} />
          {!bare && <SiteHeader />}
          <main className="min-h-screen w-full overflow-x-clip">
            {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
            <Outlet />
          </main>
          {!bare && <SiteFooter />}
          {!bare && <WhatsAppCommunityPopup />}
          {!bare && <PromoWelcomePopup />}
          <FloatingMiniPlayer />
          <Toaster richColors position="top-center" />
        </MiniPlayerProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}
