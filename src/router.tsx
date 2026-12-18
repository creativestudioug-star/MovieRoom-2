import { QueryClient, dehydrate, hydrate } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

export const getRouter = () => {
  // One client per request: a module-level QueryClient leaks cached data between SSR requests.
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        gcTime: typeof window === "undefined" ? Infinity : 1000 * 60 * 10,
        refetchOnWindowFocus: false,
        retry: 1,
      },
    },
  });

  const router = createRouter({
    routeTree,
    context: { queryClient },
    // Dehydrate SSR-prefetched QueryClient data into HTML and rehydrate on the client
    // before React hydrates, preventing server/client hydration mismatches.
    dehydrate: () => ({
      queryClientState: JSON.stringify(dehydrate(queryClient)),
    }),
    hydrate: (dehydrated) => {
      if (typeof dehydrated?.queryClientState === "string" && dehydrated.queryClientState.length > 0) {
        try {
          hydrate(queryClient, JSON.parse(dehydrated.queryClientState));
        } catch {
          // Ignore malformed dehydrated state and let client queries fetch cleanly
        }
      }
    },
    scrollRestoration: true,
    // Instant route & loader preloading on hover/touch intent
    defaultPreload: "intent",
    defaultPreloadDelay: 25,
    // Show pending feedback promptly instead of waiting 1000ms
    defaultPendingMs: 120,
    defaultPendingMinMs: 180,
    // Lets Query own freshness; set caching defaults on the QueryClient, not the router.
    defaultPreloadStaleTime: 0,
  });

  return router;
};
