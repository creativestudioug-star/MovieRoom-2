import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  PlaybackSourceSelector,
  buildAvailablePlaybackSources,
  extractRiveStreamMode,
  type PlaybackSourceId,
} from "@/components/ms/PlaybackSourceSelector";
import { RiveStreamEmbedPlayer } from "@/components/ms/RiveStreamEmbedPlayer";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
  useRouter: () => ({ navigate: vi.fn() }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
    },
  },
}));

vi.mock("@/components/ms/WatchGate", () => ({
  SubscriptionRequiredModal: ({ title }: { title?: string }) => (
    <div data-testid="subscription-modal">Subscribe to continue {title}</div>
  ),
}));

const ENABLED_CONFIG = {
  provider: "rivestream" as const,
  enabled: true,
  defaultMode: "standard" as const,
  supportedContentTypes: ["movie" as const, "tv" as const],
  movieEnabled: true,
  tvEnabled: true,
  downloadsEnabled: false,
  allowedOrigin: "https://www.rivestream.app",
  modes: ["standard" as const, "aggregator" as const, "torrent" as const],
};

describe("PlaybackSourceSelector & provider availability", () => {
  it("lists primary source plus neutral Server 1/2/3 playback modes when enabled and TMDB ID exists", () => {
    const sources = buildAvailablePlaybackSources({
      primaryLabel: "MovieStream HD",
      hasPrimarySource: true,
      contentType: "movie",
      tmdbId: 533535,
      riveConfig: ENABLED_CONFIG,
    });

    expect(sources.map((s) => s.label)).toEqual([
      "MovieStream HD",
      "Server 1 (HD)",
      "Server 2 (Multi)",
      "Server 3 (Alt)",
    ]);
    expect(sources.map((s) => s.id)).toEqual([
      "primary",
      "rivestream:standard",
      "rivestream:aggregator",
      "rivestream:torrent",
    ]);
  });

  it("hides RiveStream options when provider is disabled, content type is disabled, or TMDB ID is missing", () => {
    const disabled = buildAvailablePlaybackSources({
      primaryLabel: "Bunny Stream",
      hasPrimarySource: true,
      contentType: "movie",
      tmdbId: 533535,
      riveConfig: { ...ENABLED_CONFIG, enabled: false },
    });
    expect(disabled.map((s) => s.label)).toEqual(["Bunny Stream"]);

    const missingTmdb = buildAvailablePlaybackSources({
      primaryLabel: "Bunny Stream",
      hasPrimarySource: true,
      contentType: "tv",
      tmdbId: null,
      riveConfig: ENABLED_CONFIG,
    });
    expect(missingTmdb.map((s) => s.label)).toEqual(["Bunny Stream"]);

    const tvDisabled = buildAvailablePlaybackSources({
      primaryLabel: "Bunny Stream",
      hasPrimarySource: true,
      contentType: "tv",
      tmdbId: 1396,
      riveConfig: { ...ENABLED_CONFIG, tvEnabled: false },
    });
    expect(tvDisabled.map((s) => s.label)).toEqual(["Bunny Stream"]);
  });

  it("allows switching seamlessly between Bunny Stream and RiveStream modes", () => {
    function Harness() {
      const [active, setActive] = useState<PlaybackSourceId>("primary");
      const sources = buildAvailablePlaybackSources({
        primaryLabel: "Bunny Stream",
        hasPrimarySource: true,
        contentType: "movie",
        tmdbId: 533535,
        riveConfig: ENABLED_CONFIG,
      });
      const mode = extractRiveStreamMode(active);
      return (
        <div>
          <span data-testid="active-source">{active}</span>
          <PlaybackSourceSelector
            sources={sources}
            activeSource={active}
            onSelectSource={setActive}
          />
          {mode ? (
            <RiveStreamEmbedPlayer
              embedUrl={`https://www.rivestream.app/${mode === "aggregator" ? "embed/agg" : mode === "torrent" ? "embed/torrent" : "embed"}?type=movie&id=533535`}
              title="Deadpool & Wolverine"
              onFallbackToPrimary={() => setActive("primary")}
              primaryLabel="Bunny Stream"
            />
          ) : (
            <div data-testid="primary-bunny-player">Bunny Stream Active</div>
          )}
          <button
            type="button"
            data-testid="switch-to-agg"
            onClick={() => setActive("rivestream:aggregator")}
          >
            Switch Agg
          </button>
        </div>
      );
    }

    render(<Harness />);
    expect(screen.getByTestId("primary-bunny-player")).toBeInTheDocument();
    expect(screen.getByTestId("playback-source-selector")).toHaveTextContent("Bunny Stream");

    // Switch to RiveStream Aggregator
    fireEvent.click(screen.getByTestId("switch-to-agg"));
    const iframe = screen.getByTestId("rivestream-embed-iframe") as HTMLIFrameElement;
    expect(iframe.src).toBe("https://www.rivestream.app/embed/agg?type=movie&id=533535");

    // Simulate iframe load and click fallback button to return to Bunny Stream
    fireEvent.load(iframe);
    fireEvent.click(screen.getByRole("button", { name: /use bunny stream/i }));
    expect(screen.getByTestId("primary-bunny-player")).toBeInTheDocument();
  });
});

describe("RiveStreamEmbedPlayer", () => {
  it("renders responsive iframe for valid RiveStream TV episode URL and updates cleanly when episode changes", () => {
    const { rerender } = render(
      <RiveStreamEmbedPlayer
        embedUrl="https://www.rivestream.app/embed?type=tv&id=1396&season=1&episode=1"
        title="Breaking Bad"
        subtitle="S1 E1 · Pilot"
      />,
    );

    // No blocking playback loader overlay is rendered
    expect(screen.queryByTestId("rivestream-loading-overlay")).toBeNull();

    const iframe1 = screen.getByTestId("rivestream-embed-iframe") as HTMLIFrameElement;
    expect(iframe1.src).toBe(
      "https://www.rivestream.app/embed?type=tv&id=1396&season=1&episode=1",
    );
    expect(iframe1.getAttribute("allow")).toContain("fullscreen");

    fireEvent.load(iframe1);
    expect(screen.queryByTestId("rivestream-loading-overlay")).toBeNull();

    // Switching to S1 E2 automatically updates iframe src using series TMDB ID 1396
    rerender(
      <RiveStreamEmbedPlayer
        embedUrl="https://www.rivestream.app/embed?type=tv&id=1396&season=1&episode=2"
        title="Breaking Bad"
        subtitle="S1 E2 · Cat's in the Bag..."
      />,
    );
    const iframe2 = screen.getByTestId("rivestream-embed-iframe") as HTMLIFrameElement;
    expect(iframe2.src).toBe(
      "https://www.rivestream.app/embed?type=tv&id=1396&season=1&episode=2",
    );
  });

  it("blocks untrusted non-RiveStream URLs without mounting an iframe", () => {
    render(
      <RiveStreamEmbedPlayer
        embedUrl="https://malicious.example.com/embed?type=movie&id=533535"
        title="Untrusted Test"
      />,
    );

    expect(screen.queryByTestId("rivestream-embed-iframe")).toBeNull();
    expect(screen.getByTestId("rivestream-error-overlay")).toBeInTheDocument();
  });

  it("supports both desktop native fullscreen and mobile pseudo-fullscreen fallback", async () => {
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    render(
      <RiveStreamEmbedPlayer
        embedUrl="https://www.rivestream.app/embed?type=movie&id=533535"
        title="Fullscreen Test"
      />,
    );

    const shell = screen.getByTestId("rivestream-player-shell");
    const fsBtn = screen.getByTestId("rivestream-fullscreen-btn");

    // Desktop native Fullscreen API path
    (shell as HTMLElement & { requestFullscreen?: () => Promise<void> }).requestFullscreen =
      requestFullscreen;
    await act(async () => {
      fireEvent.click(fsBtn);
    });
    expect(requestFullscreen).toHaveBeenCalledTimes(1);

    // Mobile Safari / restricted WebView fallback when native requestFullscreen rejects
    (shell as HTMLElement & { requestFullscreen?: () => Promise<void> }).requestFullscreen = vi
      .fn()
      .mockRejectedValue(new Error("Not supported on mobile Safari"));

    await act(async () => {
      fireEvent.click(fsBtn);
    });
    expect(shell.getAttribute("data-fullscreen")).toBe("true");
  });

  it("enforces MovieStream free preview limit by tearing down the iframe and showing the subscription modal", async () => {
    const beat = vi.fn().mockResolvedValue({ remaining: 0, unlimited: false });
    render(
      <RiveStreamEmbedPlayer
        embedUrl="https://www.rivestream.app/embed?type=movie&id=533535"
        title="Preview Locked Movie"
        preview={{ remaining: 15, beat }}
      />,
    );

    expect(screen.getByTestId("rivestream-preview-countdown")).toBeInTheDocument();
    const iframe = screen.getByTestId("rivestream-embed-iframe");

    await act(async () => {
      fireEvent.load(iframe);
      await Promise.resolve();
    });

    expect(beat).toHaveBeenCalledWith("start");
    expect(screen.queryByTestId("rivestream-embed-iframe")).toBeNull();
    expect(screen.getByTestId("subscription-modal")).toHaveTextContent(
      "Subscribe to continue Preview Locked Movie",
    );
  });
});
