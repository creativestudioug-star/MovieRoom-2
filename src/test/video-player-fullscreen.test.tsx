import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, dehydrate, hydrate } from "@tanstack/react-query";
import { VideoPlayer } from "@/components/ms/VideoPlayer";
import { PlayerLoading } from "@/components/ms/WatchGate";
import { preconnectMediaOrigin, resetStreamWarmState } from "@/lib/stream-warm";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>{children}</a>
  ),
  useRouter: () => ({
    history: { canGoBack: () => false, back: vi.fn() },
    navigate: vi.fn(),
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

describe("VideoPlayer mobile fullscreen & SSR hydration helpers", () => {
  beforeEach(() => {
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    document.documentElement.removeAttribute("data-player-fullscreen");
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
  });

  it("falls back to true full-viewport pseudo-fullscreen and restores page state on exit", async () => {
    const { container } = render(
      <VideoPlayer src="https://example.com/movie.mp4" title="Test Movie" />,
    );

    const root = container.firstElementChild as HTMLElement;
    // Simulate environment where container requestFullscreen & webkitEnterFullscreen are unavailable
    Object.defineProperty(root, "requestFullscreen", { value: undefined, configurable: true });

    const fsButton = screen.getByRole("button", { name: "Enter fullscreen" });
    fireEvent.click(fsButton);

    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-player-fullscreen")).toBe("true");
    });
    expect(root.className).toContain("fixed");
    expect(root.className).toContain("inset-0");

    const exitButton = screen.getByRole("button", { name: "Exit fullscreen" });
    fireEvent.click(exitButton);

    await waitFor(() => {
      expect(document.documentElement.hasAttribute("data-player-fullscreen")).toBe(false);
    });
  });

  it("uses native iOS Safari webkitEnterFullscreen for premium playback when container Fullscreen API is absent", async () => {
    const { container } = render(
      <VideoPlayer src="https://example.com/movie.mp4" title="iOS Movie" />,
    );

    const root = container.firstElementChild as HTMLElement;
    const video = container.querySelector("video") as HTMLVideoElement & {
      webkitEnterFullscreen?: () => void;
    };
    const webkitEnter = vi.fn();
    Object.defineProperty(root, "requestFullscreen", { value: undefined, configurable: true });
    Object.defineProperty(video, "webkitEnterFullscreen", {
      value: webkitEnter,
      configurable: true,
    });

    fireEvent.click(screen.getByRole("button", { name: "Enter fullscreen" }));

    await waitFor(() => {
      expect(webkitEnter).toHaveBeenCalledTimes(1);
    });
  });

  it("dehydrates and rehydrates TanStack Query state cleanly via JSON for SSR hydration", () => {
    const serverQc = new QueryClient();
    serverQc.setQueryData(["homepage-catalog"], { featured: { id: "1", title: "Demo" } });

    const serialized = JSON.stringify(dehydrate(serverQc));
    const clientQc = new QueryClient();
    hydrate(clientQc, JSON.parse(serialized));

    expect(clientQc.getQueryData(["homepage-catalog"])).toEqual({
      featured: { id: "1", title: "Demo" },
    });
  });

  it("automatically switches to fallbackUrl when the primary direct CDN stream errors", async () => {
    const { container } = render(
      <VideoPlayer
        src="https://cdn.example.com/direct-expired.mp4"
        fallbackUrl="/api/yocinema/play?ticket=fresh"
        title="Failover Movie"
      />,
    );

    const video = container.querySelector("video") as HTMLVideoElement;
    expect(video.getAttribute("src")).toBe("https://cdn.example.com/direct-expired.mp4");

    fireEvent.error(video);

    await waitFor(() => {
      expect(video.getAttribute("src")).toBe("/api/yocinema/play?ticket=fresh");
    });
  });

  it("injects deduplicated preconnect and dns-prefetch hints for safe HTTPS media origins only", () => {
    resetStreamWarmState();
    document.head.querySelectorAll('link[rel="preconnect"], link[rel="dns-prefetch"]').forEach((n) => n.remove());

    preconnectMediaOrigin("https://media-cdn.example.com/path/video.mp4?token=abc");
    preconnectMediaOrigin("https://media-cdn.example.com/other/file.mp4");
    preconnectMediaOrigin("http://insecure.example.com/video.mp4");

    const preconnects = Array.from(document.head.querySelectorAll('link[rel="preconnect"]'));
    expect(preconnects).toHaveLength(1);
    expect(preconnects[0]?.getAttribute("href")).toBe("https://media-cdn.example.com");
  });

  it("streams progressively with preload='metadata' and renders no blocking playback loaders", async () => {
    const { container } = render(
      <VideoPlayer src="https://example.com/munowatch-movie.mp4" title="Munowatch Movie" />,
    );

    const video = container.querySelector("video") as HTMLVideoElement;
    expect(video.preload).toBe("metadata");
    expect(video.autoplay).toBe(true);
    expect(screen.queryByTestId("player-loading-skeleton")).toBeNull();
    expect(screen.queryByTestId("player-buffering-indicator")).toBeNull();

    fireEvent.playing(video);
    fireEvent.waiting(video);

    await waitFor(() => {
      expect(screen.queryByTestId("player-loading-skeleton")).toBeNull();
      expect(screen.queryByTestId("player-buffering-indicator")).toBeNull();
    });
  });

  it("does not reload or tear down <video> when parent re-renders with fresh object/array props", () => {
    const loadSpy = vi.fn();
    HTMLMediaElement.prototype.load = loadSpy;
    const qc = new QueryClient();

    const { container, rerender } = render(
      <QueryClientProvider client={qc}>
        <VideoPlayer
          src="https://example.com/progressive-movie.mp4"
          fallbackUrls={["https://backup.example.com/progressive-movie.mp4"]}
          downloadTarget={{ movieId: "movie-123" }}
          title="Stable Playback Movie"
        />
      </QueryClientProvider>,
    );

    const video = container.querySelector("video") as HTMLVideoElement;
    expect(video.getAttribute("src")).toBe("https://example.com/progressive-movie.mp4");
    expect(loadSpy).not.toHaveBeenCalled();

    // Simulate parent re-renders passing brand-new downloadTarget and fallbackUrls references
    rerender(
      <QueryClientProvider client={qc}>
        <VideoPlayer
          src="https://example.com/progressive-movie.mp4"
          fallbackUrls={["https://backup.example.com/progressive-movie.mp4"]}
          downloadTarget={{ movieId: "movie-123" }}
          title="Stable Playback Movie"
        />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={qc}>
        <VideoPlayer
          src="https://example.com/progressive-movie.mp4"
          fallbackUrls={["https://backup.example.com/progressive-movie.mp4"]}
          downloadTarget={{ movieId: "movie-123" }}
          title="Stable Playback Movie"
        />
      </QueryClientProvider>,
    );

    expect(video.getAttribute("src")).toBe("https://example.com/progressive-movie.mp4");
    expect(loadSpy).not.toHaveBeenCalled();
  });

  it("renders PlayerLoading without a blocking spinner while keeping title, subtitle, and Back control", () => {
    const onCancel = vi.fn();
    render(
      <PlayerLoading
        title="Munowatch Action"
        subtitle="HD · VJ Junior"
        stage="Resolving live Munowatch stream…"
        onCancel={onCancel}
      />,
    );

    expect(screen.queryByTestId("player-resolving-skeleton")).toBeNull();
    expect(screen.getByText("Munowatch Action")).toBeTruthy();
    expect(screen.getByText("HD · VJ Junior")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("shows Tap to play when autoplay is blocked after metadata loads", async () => {
    const notAllowed = Object.assign(new Error("play() failed because the user didn't interact"), {
      name: "NotAllowedError",
    });
    HTMLMediaElement.prototype.play = vi.fn().mockRejectedValue(notAllowed);

    const { container } = render(
      <VideoPlayer src="https://munotech2.b-cdn.net/movies/sample.mp4" title="Autoplay Blocked Movie" />,
    );

    const video = container.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "duration", { value: 5924, configurable: true });
    Object.defineProperty(video, "readyState", { value: 1, configurable: true });

    fireEvent.loadedMetadata(video);

    await waitFor(() => {
      expect(screen.queryByTestId("player-loading-skeleton")).toBeNull();
      expect(screen.getByTestId("autoplay-blocked-play-btn")).toBeTruthy();
      expect(screen.queryByTestId("tap-to-unmute-btn")).toBeNull();
      expect(screen.getByText(/1:38:44/)).toBeTruthy();
    });

    const diag = (window as Window & { __moviestreamPlaybackLog?: Array<{ stage: string }> })
      .__moviestreamPlaybackLog;
    expect(Array.isArray(diag)).toBe(true);
    expect(diag?.some((e) => e.stage === "loadedmetadata")).toBe(true);
    expect(diag?.some((e) => e.stage === "autoplay_blocked")).toBe(true);
  });

  it("retries play() on loadedmetadata when initial play() failed before metadata arrived", async () => {
    const abortErr = Object.assign(new Error("The play() request was interrupted"), {
      name: "AbortError",
    });
    const playMock = vi
      .fn()
      .mockRejectedValueOnce(abortErr)
      .mockResolvedValue(undefined);
    HTMLMediaElement.prototype.play = playMock;

    const { container } = render(
      <VideoPlayer src="https://munotech2.b-cdn.net/movies/sample.mp4" title="Paused Recovery Movie" />,
    );

    const video = container.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(video, "paused", { value: true, configurable: true });
    Object.defineProperty(video, "duration", { value: 5924, configurable: true });
    Object.defineProperty(video, "readyState", { value: 1, configurable: true });

    await waitFor(() => {
      expect(playMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    });
    const callsBeforeMetadata = playMock.mock.calls.length;

    fireEvent.loadedMetadata(video);

    await waitFor(() => {
      expect(playMock.mock.calls.length).toBeGreaterThan(callsBeforeMetadata);
    });
  });

  it("shows an actionable Retry error if no first frame arrives after loadedmetadata", async () => {
    vi.useFakeTimers();
    try {
      const { container } = render(
        <VideoPlayer src="https://munotech2.b-cdn.net/movies/stalled.mp4" title="Stalled After Metadata" />,
      );

      const video = container.querySelector("video") as HTMLVideoElement;
      Object.defineProperty(video, "duration", { value: 5924, configurable: true });
      Object.defineProperty(video, "readyState", { value: 1, configurable: true });
      Object.defineProperty(video, "paused", { value: false, configurable: true });

      fireEvent.loadedMetadata(video);
      expect(screen.queryByTestId("player-loading-skeleton")).toBeNull();

      // Advance past the post-metadata first-frame watchdog (12s)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(screen.getByRole("button", { name: /Retry playback/i })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
