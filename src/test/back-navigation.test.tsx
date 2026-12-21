import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { BackButton } from "@/components/ms/BackButton";
import { PageBackButton } from "@/components/ms/PageHeader";
import { VideoPlayer } from "@/components/ms/VideoPlayer";
import { PlayerLoading } from "@/components/ms/WatchGate";
import {
  isBareChromePath,
  popPreviousBrowseLocation,
  recordBrowseLocation,
  resetNavHistoryForTests,
} from "@/lib/nav-history";

const navigateMock = vi.fn();
const historyBackMock = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    replace,
    ...rest
  }: {
    children: ReactNode;
    to: string;
    replace?: boolean;
  }) => (
    <a href={to} data-replace={replace ? "true" : "false"} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => ({
    history: { canGoBack: () => true, back: historyBackMock },
    navigate: navigateMock,
  }),
}));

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

describe("Back buttons & player header-overlap regressions", () => {
  beforeEach(() => {
    navigateMock.mockReset();
    historyBackMock.mockReset();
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
    window.history.replaceState(null, "", "/");
  });

  it("hides global chrome deterministically on watch, admin, maintenance, and choose-catalogue routes", () => {
    expect(isBareChromePath("/watch")).toBe(true);
    expect(isBareChromePath("/watch/title/frisco-king")).toBe(true);
    expect(isBareChromePath("/watch/episode/ep-1")).toBe(true);
    expect(isBareChromePath("/admin")).toBe(true);
    expect(isBareChromePath("/admin/users")).toBe(true);
    expect(isBareChromePath("/maintenance")).toBe(true);
    expect(isBareChromePath("/choose-catalogue")).toBe(true);

    expect(isBareChromePath("/")).toBe(false);
    expect(isBareChromePath("/movies")).toBe(false);
    expect(isBareChromePath("/title/frisco-king")).toBe(false);
    expect(isBareChromePath("/sports/match-1")).toBe(false);
  });

  it("tracks browse history while skipping /watch/* and /auth so Back never loops into a player", () => {
    recordBrowseLocation("/");
    recordBrowseLocation("/originals?view=browse&type=tv");
    recordBrowseLocation("/title/frisco-king");
    recordBrowseLocation("/watch/title/frisco-king?type=tv&season=1&episode=1");
    recordBrowseLocation("/auth?redirect=%2Fwatch%2Ftitle%2Ffrisco-king");

    expect(popPreviousBrowseLocation("/title/frisco-king", "/originals")).toBe(
      "/originals?view=browse&type=tv",
    );
    expect(popPreviousBrowseLocation("/originals?view=browse&type=tv", "/")).toBe("/");
    expect(popPreviousBrowseLocation("/", "/movies")).toBe("/movies");
  });

  it("navigates BackButton and PageBackButton synchronously on first click with zero timer delay", () => {
    recordBrowseLocation("/movies");
    recordBrowseLocation("/movie/frisco-king");
    window.history.replaceState(null, "", "/movie/frisco-king");

    const { unmount } = render(<BackButton fallbackTo="/movies" />);
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith({ href: "/movies" });
    expect(historyBackMock).not.toHaveBeenCalled();
    unmount();

    navigateMock.mockReset();
    window.history.replaceState(null, "", "/movies");
    render(<PageBackButton fallbackTo="/" />);
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledWith({ href: "/" });
  });

  it("renders VideoPlayer above SiteHeader (fixed inset-0 z-[60]) and exits immediately even if fullscreen exit is slow", () => {
    const neverResolvingExit = vi.fn(() => new Promise<void>(() => {}));
    Object.defineProperty(document, "fullscreenElement", {
      value: document.body,
      configurable: true,
    });
    Object.defineProperty(document, "exitFullscreen", {
      value: neverResolvingExit,
      configurable: true,
    });

    try {
      const { container } = render(
        <VideoPlayer
          src="https://example.com/frisco-king.mp4"
          title="FRISCO KING"
          subtitle="Season 1 · Episode 1"
          backTo="/title/frisco-king"
        />,
      );

      const root = container.firstElementChild as HTMLElement;
      expect(root.className).toContain("fixed");
      expect(root.className).toContain("inset-0");
      expect(root.className).toContain("z-[60]");

      const backBtn = screen.getByRole("button", { name: "Back" });
      fireEvent.click(backBtn);
      // Duplicate rapid tap should not double-navigate
      fireEvent.click(backBtn);

      expect(navigateMock).toHaveBeenCalledTimes(1);
      expect(navigateMock).toHaveBeenCalledWith({
        href: "/title/frisco-king",
        replace: true,
      });
      expect(historyBackMock).not.toHaveBeenCalled();
      expect(neverResolvingExit).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(document, "fullscreenElement", {
        value: null,
        configurable: true,
      });
    }
  });

  it("invokes onBack immediately for inline players (e.g. sports match live/replay) without navigating away", () => {
    const onBack = vi.fn();
    render(
      <VideoPlayer
        src="https://example.com/live-match.mp4"
        title="Arsenal vs Chelsea"
        backTo="/sports/match-1"
        onBack={onBack}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("renders PlayerLoading above SiteHeader (fixed inset-0 z-[60]) with replace on Back link and a simple loader", () => {
    const { container } = render(
      <PlayerLoading
        title="FRISCO KING"
        subtitle="Season 1 · Episode 1"
        backTo="/title/frisco-king"
      />,
    );

    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain("fixed");
    expect(root.className).toContain("inset-0");
    expect(root.className).toContain("z-[60]");
    expect(screen.getByTestId("player-loader")).toBeTruthy();

    const backLink = screen.getByRole("link", { name: "Back" });
    expect(backLink.getAttribute("href")).toBe("/title/frisco-king");
    expect(backLink.getAttribute("data-replace")).toBe("true");
  });

  it("shows a simple non-blocking loader in VideoPlayer while playback is not ready and hides it once playing", () => {
    const { container } = render(
      <VideoPlayer
        src="https://example.com/frisco-king.mp4"
        title="FRISCO KING"
        backTo="/title/frisco-king"
      />,
    );

    const loader = screen.getByTestId("player-loader");
    expect(loader.className).toContain("pointer-events-none");

    const video = container.querySelector("video") as HTMLVideoElement;
    fireEvent.canPlay(video);
    expect(screen.queryByTestId("player-loader")).toBeNull();
  });
});
