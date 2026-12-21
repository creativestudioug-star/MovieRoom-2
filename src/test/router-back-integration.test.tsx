import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { BackButton } from "@/components/ms/BackButton";
import { VideoPlayer } from "@/components/ms/VideoPlayer";
import {
  isBareChromePath,
  recordBrowseLocation,
  resetNavHistoryForTests,
} from "@/lib/nav-history";

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
      onAuthStateChange: vi.fn().mockReturnValue({
        data: { subscription: { unsubscribe: vi.fn() } },
      }),
    },
  },
}));

describe("Real TanStack Router Back navigation integration", () => {
  beforeEach(() => {
    resetNavHistoryForTests();
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
  });

  it("navigates immediately from VideoPlayer -> title detail -> previous browse page with zero render loops", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    let rootRenderCount = 0;
    const rootRoute = createRootRoute({
      component: function TestRoot() {
        rootRenderCount += 1;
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
        return (
          <div>
            {!bare && <header data-testid="site-header">MOVIESTREAM</header>}
            <Outlet />
          </div>
        );
      },
    });

    const originalsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/originals",
      component: () => <div data-testid="originals-page">Originals Catalog</div>,
    });

    const titleRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/title/$detailPath",
      component: () => (
        <div data-testid="title-page">
          <BackButton fallbackTo="/originals" />
          <h1>Frisco King</h1>
        </div>
      ),
    });

    const watchRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/watch/title/$detailPath",
      component: () => (
        <VideoPlayer
          src="https://example.com/frisco-king.mp4"
          title="FRISCO KING"
          subtitle="Season 1 · Episode 1"
          backTo="/title/frisco-king"
        />
      ),
    });

    const routeTree = rootRoute.addChildren([originalsRoute, titleRoute, watchRoute]);
    const memoryHistory = createMemoryHistory({
      initialEntries: ["/originals?view=browse&type=tv"],
    });
    const router = createRouter({
      routeTree,
      history: memoryHistory,
    });

    try {
      render(<RouterProvider router={router} />);

      await waitFor(() => {
        expect(screen.getByTestId("originals-page")).toBeTruthy();
        expect(screen.getByTestId("site-header")).toBeTruthy();
      });

      await act(async () => {
        await router.navigate({ href: "/title/frisco-king" });
      });
      await waitFor(() => {
        expect(screen.getByTestId("title-page")).toBeTruthy();
        expect(screen.getByTestId("site-header")).toBeTruthy();
      });

      await act(async () => {
        await router.navigate({ href: "/watch/title/frisco-king?type=tv&season=1&episode=1" });
      });
      await waitFor(() => {
        expect(screen.getByText("FRISCO KING")).toBeTruthy();
      });
      // SiteHeader must NOT overlap the player on /watch/*
      expect(screen.queryByTestId("site-header")).toBeNull();

      // Click player Back button -> must immediately go to /title/frisco-king (and show header again)
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      await waitFor(() => {
        expect(screen.getByTestId("title-page")).toBeTruthy();
        expect(screen.getByTestId("site-header")).toBeTruthy();
      });
      expect(router.state.location.pathname).toBe("/title/frisco-king");

      // Click title page BackButton -> must immediately return to /originals?view=browse&type=tv (not /watch/*)
      fireEvent.click(screen.getByRole("button", { name: "Go back" }));
      await waitFor(() => {
        expect(screen.getByTestId("originals-page")).toBeTruthy();
      });
      expect(router.state.location.href).toBe("/originals?view=browse&type=tv");

      // Ensure no infinite render loop or useSyncExternalStore snapshot tearing occurred
      expect(rootRenderCount).toBeLessThan(30);
      const fatalErrors = errorSpy.mock.calls.filter(([msg]) =>
        /getSnapshot|Maximum update depth|infinite loop|removeChild/i.test(String(msg ?? "")),
      );
      expect(fatalErrors).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("never deletes React-managed <meta name='referrer'> nodes when leaving a watch route", async () => {
    // Simulate a React-managed <meta name="referrer"> in document.head (as rendered by TanStack <HeadContent />)
    const reactManagedMeta = document.createElement("meta");
    reactManagedMeta.name = "referrer";
    reactManagedMeta.content = "strict-origin-when-cross-origin";
    reactManagedMeta.setAttribute("data-testid", "react-managed-referrer");
    document.head.appendChild(reactManagedMeta);

    const routeReferrerMeta = document.createElement("meta");
    routeReferrerMeta.name = "referrer";
    routeReferrerMeta.content = "no-referrer";
    routeReferrerMeta.setAttribute("data-testid", "watch-route-referrer");
    document.head.appendChild(routeReferrerMeta);

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const titleRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/title/$detailPath",
      component: () => <div data-testid="title-page-after-exit">Title Page</div>,
    });
    const watchRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/watch/title/$detailPath",
      component: () => (
        <VideoPlayer
          src="https://example.com/movie.mp4"
          title="FRISCO KING"
          backTo="/title/frisco-king"
        />
      ),
    });

    const router = createRouter({
      routeTree: rootRoute.addChildren([titleRoute, watchRoute]),
      history: createMemoryHistory({ initialEntries: ["/watch/title/frisco-king"] }),
    });

    try {
      render(<RouterProvider router={router} />);
      await waitFor(() => {
        expect(screen.getByText("FRISCO KING")).toBeTruthy();
      });

      // React-managed <meta> nodes must still be attached to document.head while VideoPlayer is mounted
      expect(reactManagedMeta.parentNode).toBe(document.head);
      expect(routeReferrerMeta.parentNode).toBe(document.head);

      // Clicking Back must unmount VideoPlayer cleanly without detaching React-managed <meta> nodes
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      await waitFor(() => {
        expect(screen.getByTestId("title-page-after-exit")).toBeTruthy();
      });

      expect(reactManagedMeta.parentNode).toBe(document.head);
      expect(routeReferrerMeta.parentNode).toBe(document.head);
      expect(document.head.querySelector('meta[data-ms-player-referrer="true"]')).toBeNull();
    } finally {
      reactManagedMeta.remove();
      routeReferrerMeta.remove();
    }
  });
});
