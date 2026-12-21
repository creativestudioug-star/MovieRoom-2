import { useCallback, useEffect, useMemo } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RiveStreamEmbedPlayer } from "@/components/ms/RiveStreamEmbedPlayer";
import {
  PlaybackSourceSelector,
  buildAvailablePlaybackSources,
  extractRiveStreamMode,
  useRiveStreamConfig,
  useRiveStreamPlayback,
  type PlaybackSourceId,
} from "@/components/ms/PlaybackSourceSelector";
import { Paywall } from "@/components/ms/WatchGate";
import { previewHeartbeat } from "@/lib/stream.functions";
import type { RiveStreamContentType, RiveStreamPlaybackMode } from "@/lib/rivestream.functions";

type RiveStreamWatchSearch = {
  type: RiveStreamContentType;
  tmdbId: number;
  mode?: RiveStreamPlaybackMode;
  season?: number;
  episode?: number;
  seasonsCount?: number;
  title?: string;
  year?: number;
  poster?: string;
};

function parsePositiveIntParam(raw: unknown, max: number): number | undefined {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > max) return undefined;
  return n;
}

function parseModeParam(raw: unknown): RiveStreamPlaybackMode | undefined {
  if (raw === "standard" || raw === "aggregator" || raw === "torrent") return raw;
  return undefined;
}

function parseSafePosterParam(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("/") || trimmed.startsWith("https://")) return trimmed;
  return undefined;
}

export const Route = createFileRoute("/_authenticated/watch/rivestream")({
  validateSearch: (raw: Record<string, unknown>): RiveStreamWatchSearch => {
    const type: RiveStreamContentType = raw["type"] === "tv" ? "tv" : "movie";
    const tmdbId = parsePositiveIntParam(raw["tmdbId"], 999_999_999) ?? 0;
    const mode = parseModeParam(raw["mode"]);
    const season = type === "tv" ? parsePositiveIntParam(raw["season"], 200) ?? 1 : undefined;
    const episode = type === "tv" ? parsePositiveIntParam(raw["episode"], 5_000) ?? 1 : undefined;
    const seasonsCount =
      type === "tv" ? parsePositiveIntParam(raw["seasonsCount"], 50) ?? 5 : undefined;
    const title =
      typeof raw["title"] === "string" && raw["title"].trim().length > 0
        ? raw["title"].trim().slice(0, 140)
        : undefined;
    const year = parsePositiveIntParam(raw["year"], 2100);
    const poster = parseSafePosterParam(raw["poster"]);

    return {
      type,
      tmdbId,
      ...(mode ? { mode } : {}),
      ...(season ? { season } : {}),
      ...(episode ? { episode } : {}),
      ...(seasonsCount ? { seasonsCount } : {}),
      ...(title ? { title } : {}),
      ...(year ? { year } : {}),
      ...(poster ? { poster } : {}),
    };
  },
  head: () => ({
    meta: [
      { title: "Stream Player — MovieStream" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: WatchRiveStreamPage,
});

function WatchRiveStreamPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const beat = useServerFn(previewHeartbeat);
  const riveConfigQuery = useRiveStreamConfig();

  const returnTo = "/rivestream" as const;
  const hasValidTmdbId = search.tmdbId > 0;
  const resolvedMode: RiveStreamPlaybackMode =
    search.mode ?? riveConfigQuery.data?.defaultMode ?? "standard";
  const activeSource: PlaybackSourceId = `rivestream:${resolvedMode}`;

  const availableSources = useMemo(
    () =>
      buildAvailablePlaybackSources({
        primaryLabel: "MovieStream Player",
        hasPrimarySource: false,
        contentType: search.type,
        tmdbId: hasValidTmdbId ? search.tmdbId : null,
        riveConfig: riveConfigQuery.data,
      }),
    [hasValidTmdbId, riveConfigQuery.data, search.tmdbId, search.type],
  );

  const season = search.type === "tv" ? search.season ?? 1 : undefined;
  const episode = search.type === "tv" ? search.episode ?? 1 : undefined;
  const maxSeasons = Math.max(search.seasonsCount ?? 5, season ?? 1, 1);

  const rivePlaybackQuery = useRiveStreamPlayback({
    enabled: hasValidTmdbId,
    type: search.type,
    tmdbId: hasValidTmdbId ? search.tmdbId : null,
    mode: resolvedMode,
    season,
    episode,
  });

  const updateSearch = useCallback(
    (patch: Partial<RiveStreamWatchSearch>) => {
      void navigate({
        to: "/watch/rivestream",
        search: {
          ...search,
          ...patch,
        },
        replace: true,
      });
    },
    [navigate, search],
  );

  const handleSelectSource = useCallback(
    (nextSource: PlaybackSourceId) => {
      const nextMode = extractRiveStreamMode(nextSource);
      if (nextMode) {
        updateSearch({ mode: nextMode });
      }
    },
    [updateSearch],
  );

  // Keep document title crisp when switching episodes or servers
  const displayTitle =
    search.title || (search.type === "tv" ? "TV Series" : "Movie");
  const displaySubtitle =
    search.type === "tv"
      ? `Season ${season} · Episode ${episode}${search.year ? ` · ${search.year}` : ""}`
      : `${search.year ? `${search.year} · ` : ""}MovieStream`;

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.title = `${displayTitle} — MovieStream`;
    }
  }, [displayTitle]);

  if (!hasValidTmdbId) {
    return (
      <div className="mx-auto flex min-h-[75vh] max-w-md flex-col items-center justify-center px-6 text-center">
        <h1 className="font-display text-3xl text-foreground">Invalid Title ID</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Choose a movie or TV show from Stream Hub to start watching.
        </p>
        <Button asChild variant="hero" className="mt-6">
          <Link to={returnTo}>Browse Stream Hub</Link>
        </Button>
      </div>
    );
  }

  const activePlaybackData = rivePlaybackQuery.data;
  const activeIsResolving = rivePlaybackQuery.isLoading || rivePlaybackQuery.isFetching;
  const activeIsError = rivePlaybackQuery.isError;

  if (
    activePlaybackData &&
    !activePlaybackData.success &&
    (activePlaybackData.code === "PREVIEW_USED" || activePlaybackData.code === "PROMO_EXPIRED")
  ) {
    return (
      <Paywall
        title={displayTitle}
        {...(search.poster ? { backdrop: search.poster } : {})}
        backTo={returnTo}
        variant={activePlaybackData.code === "PROMO_EXPIRED" ? "promo-expired" : "preview-ended"}
      />
    );
  }

  const previewConfig =
    activePlaybackData?.success && activePlaybackData.previewRemaining !== null
      ? {
          remaining: activePlaybackData.previewRemaining,
          beat: (action: "start" | "tick" | "pause") => beat({ data: { action } }),
        }
      : undefined;

  const modeLabel =
    resolvedMode === "aggregator"
      ? "Server 2 (Multi)"
      : resolvedMode === "torrent"
        ? "Server 3 (Alt)"
        : "Server 1 (HD)";

  const headerActions = (
    <div className="flex items-center gap-1.5 sm:gap-2">
      {search.type === "tv" && season && episode && (
        <div className="flex items-center gap-1 rounded-lg border border-white/15 bg-black/70 px-1.5 py-1 text-xs text-white">
          <label className="sr-only" htmlFor="rs-season-select">
            Season
          </label>
          <select
            id="rs-season-select"
            aria-label="Season"
            value={season}
            onChange={(e) => {
              const nextSeason = Number(e.target.value) || 1;
              updateSearch({ season: nextSeason, episode: 1 });
            }}
            className="h-7 rounded bg-zinc-900 px-1.5 text-xs font-medium text-white outline-none focus:ring-1 focus:ring-primary"
          >
            {Array.from({ length: Math.min(maxSeasons, 30) }, (_, i) => i + 1).map((sNum) => (
              <option key={sNum} value={sNum}>
                S{sNum}
              </option>
            ))}
          </select>
          <label className="sr-only" htmlFor="rs-episode-select">
            Episode
          </label>
          <select
            id="rs-episode-select"
            aria-label="Episode"
            value={episode}
            onChange={(e) => {
              const nextEpisode = Number(e.target.value) || 1;
              updateSearch({ episode: nextEpisode });
            }}
            className="h-7 rounded bg-zinc-900 px-1.5 text-xs font-medium text-white outline-none focus:ring-1 focus:ring-primary"
          >
            {Array.from({ length: 30 }, (_, i) => i + 1).map((eNum) => (
              <option key={eNum} value={eNum}>
                E{eNum}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => updateSearch({ episode: Math.min(episode + 1, 500) })}
            title={`Next: S${season} E${episode + 1}`}
            aria-label="Next episode"
            className="inline-flex h-7 items-center gap-0.5 rounded bg-primary/90 px-2 text-xs font-semibold text-white transition hover:bg-primary"
          >
            <span className="hidden sm:inline">Next</span>
            <ChevronRight className="size-3.5" />
          </button>
        </div>
      )}
      <PlaybackSourceSelector
        sources={availableSources}
        activeSource={activeSource}
        onSelectSource={handleSelectSource}
      />
    </div>
  );

  return (
    <RiveStreamEmbedPlayer
      key={`rivestream-${resolvedMode}-${search.type}-${search.tmdbId}-${season ?? 0}-${episode ?? 0}`}
      embedUrl={activePlaybackData?.success ? activePlaybackData.embedUrl : null}
      allowedOrigin={riveConfigQuery.data?.allowedOrigin}
      modeLabel={modeLabel}
      isResolving={activeIsResolving}
      resolveError={
        activePlaybackData && !activePlaybackData.success
          ? activePlaybackData.error
          : activeIsError
            ? "Could not connect to the playback service. Please try again."
            : null
      }
      title={displayTitle}
      subtitle={displaySubtitle}
      poster={search.poster}
      backTo={returnTo}
      headerActions={headerActions}
      preview={previewConfig}
    />
  );
}
