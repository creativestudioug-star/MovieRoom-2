import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { toCdnAssetUrl } from "@/lib/cdn";
import { logPlaybackStage } from "@/lib/playback-diagnostics";
import { reportPlaybackMetric } from "@/lib/playback-metrics";
import {
  consumePlayClickStart,
  preconnectKnownVideoCdn,
  preconnectMediaOrigin,
} from "@/lib/stream-warm";
import { getStream, previewHeartbeat } from "@/lib/stream.functions";
import {
  buildAuthRedirectSearch,
  isUnauthorizedAuthError,
  savePendingAuthIntent,
} from "@/lib/auth-guard";
import { VideoPlayer } from "@/components/ms/VideoPlayer";
import { BunnyStreamPlayer } from "@/components/ms/BunnyStreamPlayer";
import { RiveStreamEmbedPlayer } from "@/components/ms/RiveStreamEmbedPlayer";
import {
  PlaybackSourceSelector,
  buildAvailablePlaybackSources,
  extractRiveStreamMode,
  getPrimaryProviderLabel,
  isScrpHdSource,
  isVidSrcSource,
  useRiveStreamConfig,
  useRiveStreamPlayback,
  useScrpHdConfig,
  useScrpHdPlayback,
  useVidSrcConfig,
  useVidSrcPlayback,
  type PlaybackSourceId,
} from "@/components/ms/PlaybackSourceSelector";
import { Paywall, PlayerLoading } from "@/components/ms/WatchGate";
import { useSaveProgress } from "@/hooks/use-progress";
import { useMiniPlayer } from "@/hooks/use-mini-player";
import { fetchCatalogEpisodeById } from "@/lib/catalog.functions";

const episodeDetailQuery = (id: string) =>
  queryOptions({
    queryKey: ["episode", id],
    staleTime: 1000 * 60 * 2,
    gcTime: 1000 * 60 * 15,
    refetchOnWindowFocus: false,
    queryFn: async () => fetchCatalogEpisodeById({ data: { id } }).catch(() => null),
  });

export const Route = createFileRoute("/_authenticated/watch/episode/$id")({
  loader: ({ context, params }) => {
    preconnectKnownVideoCdn();
    void context.queryClient.prefetchQuery(episodeDetailQuery(params.id)).catch(() => null);
    void context.queryClient
      .prefetchQuery({
        queryKey: ["stream-ep", params.id, 0],
        staleTime: 240_000,
        gcTime: 360_000,
        queryFn: () => getStream({ data: { episodeId: params.id } }),
      })
      .catch(() => null);
  },
  head: () => ({
    meta: [
      { title: "Now playing — MovieStream" },
      { name: "robots", content: "noindex" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: WatchEpisode,
});

function WatchEpisode() {
  const { id } = Route.useParams();
  const { userId } = Route.useRouteContext();
  const navigate = useNavigate();
  const fetchStream = useServerFn(getStream);
  const beat = useServerFn(previewHeartbeat);
  const authRedirectedRef = useRef(false);
  const autoRefreshCountRef = useRef(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const { consumeResumeHandoff } = useMiniPlayer();
  const watchUrl = `/watch/episode/${encodeURIComponent(id)}`;
  const pipResumeAt = useMemo(() => consumeResumeHandoff(watchUrl), [consumeResumeHandoff, watchUrl]);
  const clickStartedAtRef = useRef<number | undefined>(undefined);
  const [clientStreamFetchMs, setClientStreamFetchMs] = useState<number | undefined>(undefined);
  const [activeSource, setActiveSource] = useState<PlaybackSourceId>("primary");

  useEffect(() => {
    preconnectKnownVideoCdn();
    clickStartedAtRef.current = consumePlayClickStart();
    autoRefreshCountRef.current = 0;
    setRefreshNonce(0);
    setClientStreamFetchMs(undefined);
  }, [id]);

  const ep = useQuery(episodeDetailQuery(id));
  const stream = useQuery({
    queryKey: ["stream-ep", id, refreshNonce],
    staleTime: 240_000,
    gcTime: 360_000,
    retry: (failureCount, error) => !isUnauthorizedAuthError(error) && failureCount < 1,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () => {
      const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
      logPlaybackStage({
        stage: "stream_api_start",
        title: id,
        detail: { route: "watch.episode.$id", refreshNonce },
      });
      try {
        const res = await fetchStream({
          data: { episodeId: id, ...(refreshNonce > 0 ? { forceRefresh: true } : {}) },
        });
        const elapsed = Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0));
        setClientStreamFetchMs(res.ok && typeof res.resolveMs === "number" ? Math.max(elapsed, res.resolveMs) : elapsed);
        if (res.ok) {
          logPlaybackStage({
            stage: "stream_api_resolved",
            title: id,
            src: res.url,
            elapsedMs: elapsed,
            detail: {
              ok: true,
              provider: res.provider,
              format: res.videoFormat,
              sourceCount: (res.sources?.length ?? 0) + (res.fallbackUrl ? 1 : 0) + 1,
              resolveMs: res.resolveMs ?? null,
              hasProxyFallback: Boolean(res.fallbackUrl?.startsWith("/api/")),
            },
          });
        } else {
          logPlaybackStage({
            stage: "stream_api_resolved",
            title: id,
            elapsedMs: elapsed,
            level: "warn",
            detail: { ok: false, reason: res.reason },
          });
        }
        if (res.ok && res.url.startsWith("https://")) {
          preconnectMediaOrigin(res.url, { cors: res.videoFormat === "hls" });
        }
        if (!res.ok && res.reason === "provider-error") {
          reportPlaybackMetric({
            kind: "stream-fail",
            provider: "munowatch",
            format: "unknown",
            streamFetchMs: elapsed,
            errorCode: "provider_error",
          });
        }
        return res;
      } catch (err) {
        logPlaybackStage({
          stage: "stream_api_error",
          title: id,
          elapsedMs: Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0)),
          level: "error",
          detail: { message: err instanceof Error ? err.message : String(err) },
        });
        if (!isUnauthorizedAuthError(err)) {
          reportPlaybackMetric({
            kind: "stream-fail",
            provider: "munowatch",
            format: "unknown",
            streamFetchMs: Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0)),
            errorCode: "stream_fetch_error",
          });
        }
        throw err;
      }
    },
  });
  const downloadTarget = useMemo(() => ({ episodeId: id }), [id]);
  const save = useSaveProgress(userId, { episodeId: id });

  const handleSourceExpired = useCallback(() => {
    if (autoRefreshCountRef.current >= 2) return false;
    autoRefreshCountRef.current += 1;
    setRefreshNonce((n) => n + 1);
    return true;
  }, []);

  const isAuthErr = isUnauthorizedAuthError(stream.error);

  useEffect(() => {
    if (!isAuthErr || authRedirectedRef.current) return;
    authRedirectedRef.current = true;
    const destination = `/watch/episode/${encodeURIComponent(id)}`;
    const title = ep.data?.series?.title;
    savePendingAuthIntent({
      redirect: destination,
      movieId: id,
      title,
    });
    void supabase.auth.signOut({ scope: "local" }).catch(() => null);
    void navigate({
      to: "/auth",
      search: buildAuthRedirectSearch({
        redirect: destination,
        movieId: id,
        title,
      }),
      replace: true,
    });
  }, [isAuthErr, id, ep.data?.series?.title, navigate]);

  // Always use the TMDB SERIES ID (never an episode ID) together with season_number & episode_number
  const seriesTmdbId =
    typeof (ep.data?.series as { tmdb_id?: number | null } | null | undefined)?.tmdb_id === "number"
      ? (ep.data?.series as { tmdb_id?: number | null }).tmdb_id ?? null
      : null;
  const hasTmdbAltSources = typeof seriesTmdbId === "number" && seriesTmdbId > 0;
  const riveConfigQuery = useRiveStreamConfig({ enabled: hasTmdbAltSources });
  const vidsrcConfigQuery = useVidSrcConfig({ enabled: hasTmdbAltSources });
  const scrpHdConfigQuery = useScrpHdConfig({ enabled: hasTmdbAltSources });
  const primaryProviderLabel = getPrimaryProviderLabel(
    stream.data?.ok ? stream.data.provider : undefined,
  );
  const availableSources = useMemo(
    () =>
      buildAvailablePlaybackSources({
        primaryLabel: primaryProviderLabel,
        hasPrimarySource: Boolean(stream.data?.ok),
        contentType: "tv",
        tmdbId: seriesTmdbId,
        riveConfig: riveConfigQuery.data,
        vidsrcConfig: vidsrcConfigQuery.data,
        scrpHdConfig: scrpHdConfigQuery.data,
      }),
    [
      primaryProviderLabel,
      riveConfigQuery.data,
      scrpHdConfigQuery.data,
      seriesTmdbId,
      stream.data?.ok,
      vidsrcConfigQuery.data,
    ],
  );
  const fallbackEmbedSource =
    !stream.isLoading && stream.data && !stream.data.ok && activeSource === "primary"
      ? (availableSources.find(
          (src) =>
            src.provider === "rivestream" ||
            src.provider === "vidsrc" ||
            src.provider === "scrphd",
        )?.id ?? "primary")
      : activeSource;
  const selectedRiveMode = extractRiveStreamMode(fallbackEmbedSource);
  const selectedVidSrc = isVidSrcSource(fallbackEmbedSource);
  const selectedScrpHd = isScrpHdSource(fallbackEmbedSource);
  // Automatically updates whenever the user changes episodes (season_number / episode_number / id)
  const rivePlaybackQuery = useRiveStreamPlayback({
    enabled: selectedRiveMode !== null,
    type: "tv",
    tmdbId: seriesTmdbId,
    mode: selectedRiveMode,
    season: ep.data?.season_number,
    episode: ep.data?.episode_number,
    seriesId: ep.data?.series?.id,
    episodeId: ep.data?.id,
  });
  const vidsrcPlaybackQuery = useVidSrcPlayback({
    enabled: selectedVidSrc,
    type: "tv",
    tmdbId: seriesTmdbId,
    season: ep.data?.season_number,
    episode: ep.data?.episode_number,
    seriesId: ep.data?.series?.id,
    episodeId: ep.data?.id,
    autoplay: vidsrcConfigQuery.data?.isCustomDomain ? true : undefined,
    autonext: true,
    startAt: pipResumeAt ?? (stream.data?.ok ? stream.data.resumePosition ?? undefined : undefined),
    dsLang: "en",
    subUrl: stream.data?.ok ? stream.data.subtitleUrl : undefined,
    subLabel: stream.data?.ok ? stream.data.subtitleLabel : undefined,
  });
  const scrpHdPlaybackQuery = useScrpHdPlayback({
    enabled: selectedScrpHd,
    type: "tv",
    tmdbId: seriesTmdbId,
    season: ep.data?.season_number,
    episode: ep.data?.episode_number,
    title: ep.data?.series?.title,
  });

  const telemetryContext = useMemo(
    () => ({
      provider:
        stream.data?.ok && stream.data.provider === "munowatch"
          ? ("munowatch" as const)
          : stream.data?.ok && stream.data.provider === "yocinema"
            ? ("yocinema" as const)
            : stream.data?.ok && stream.data.provider === "bunny"
              ? ("bunny" as const)
              : stream.data?.ok && stream.data.provider === "storage"
                ? ("storage" as const)
                : ("direct" as const),
      mediaType: "episode" as const,
      streamFetchMs:
        clientStreamFetchMs ?? (stream.data?.ok ? stream.data.resolveMs : undefined),
      clickStartedAt: clickStartedAtRef.current,
    }),
    [clientStreamFetchMs, stream.data],
  );

  if (isAuthErr) {
    return (
      <PlayerLoading
        backdrop={ep.data?.thumbnail_url || ep.data?.series?.backdrop_url || ep.data?.series?.poster_url}
        title={ep.data?.series?.title}
        subtitle={ep.data ? `S${ep.data.season_number} E${ep.data.episode_number} · ${ep.data.title}` : undefined}
        backTo={ep.data?.series?.slug ? `/series/${ep.data.series.slug}` : "/series"}
        stage="Session expired — redirecting to sign in…"
      />
    );
  }

  if ((!ep.data && ep.isLoading) || stream.isLoading) {
    return (
      <PlayerLoading
        backdrop={ep.data?.thumbnail_url || ep.data?.series?.backdrop_url || ep.data?.series?.poster_url}
        title={ep.data?.series?.title}
        subtitle={ep.data ? `S${ep.data.season_number} E${ep.data.episode_number} · ${ep.data.title}` : undefined}
        backTo={ep.data?.series?.slug ? `/series/${ep.data.series.slug}` : "/series"}
        stage={stream.isLoading ? "Resolving episode stream…" : "Loading episode details…"}
      />
    );
  }
  const e = ep.data;
  if (!e || !e.series) return <div className="p-20 text-center">Episode not found. <Link to="/series" className="text-primary">Browse series</Link></div>;
  const s = stream.data;
  if (!s || stream.error) {
    return (
      <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center px-6 text-center">
        <p className="text-base font-medium text-foreground">Couldn&apos;t start playback.</p>
        <p className="mt-1.5 text-sm text-muted-foreground">
          Please check your connection and try again.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          <Button
            variant="hero"
            disabled={stream.isFetching}
            onClick={() => setRefreshNonce((n) => n + 1)}
          >
            <RefreshCw className={`size-4 ${stream.isFetching ? "animate-spin" : ""}`} />
            {stream.isFetching ? "Retrying…" : "Try again"}
          </Button>
          <Button asChild variant="glass">
            <Link to="/series/$slug" params={{ slug: e.series.slug }}>
              Back to series
            </Link>
          </Button>
        </div>
      </div>
    );
  }
  const canUseEmbedFallback = availableSources.some(
    (src) =>
      src.provider === "rivestream" || src.provider === "vidsrc" || src.provider === "scrphd",
  );

  if (!s.ok && (s.reason === "preview-used" || s.reason === "promo-expired")) {
    return (
      <Paywall
        title={e.series.title}
        backdrop={e.series.backdrop_url}
        backTo={`/series/${e.series.slug}`}
        variant={s.reason === "promo-expired" ? "promo-expired" : "preview-ended"}
      />
    );
  }

  const effectiveSource: PlaybackSourceId =
    !s.ok && canUseEmbedFallback && activeSource === "primary"
      ? (availableSources.find(
          (src) =>
            src.provider === "rivestream" ||
            src.provider === "vidsrc" ||
            src.provider === "scrphd",
        )?.id ?? "primary")
      : activeSource;
  const effectiveRiveMode = extractRiveStreamMode(effectiveSource);
  const effectiveVidSrc = isVidSrcSource(effectiveSource);
  const effectiveScrpHd = isScrpHdSource(effectiveSource);

  if (!s.ok && !effectiveRiveMode && !effectiveVidSrc && !effectiveScrpHd) {
    const errMsg =
      s.reason === "provider-error"
        ? s.message || "The video stream server couldn't be reached right now."
        : "This episode isn't available to stream yet.";
    return (
      <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center px-6 text-center">
        <p className="text-base font-medium text-foreground">Playback unavailable</p>
        <p className="mt-1.5 text-sm text-muted-foreground">{errMsg}</p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          {s.reason === "provider-error" && (
            <Button
              variant="hero"
              disabled={stream.isFetching}
              onClick={() => setRefreshNonce((n) => n + 1)}
            >
              <RefreshCw className={`size-4 ${stream.isFetching ? "animate-spin" : ""}`} />
              {stream.isFetching ? "Retrying…" : "Try again"}
            </Button>
          )}
          <Button asChild variant="glass">
            <Link to="/series/$slug" params={{ slug: e.series.slug }}>
              Back to series
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  const list = [...(e.series.episodes ?? [])].sort((a, b) => a.season_number - b.season_number || a.episode_number - b.episode_number);
  const idx = list.findIndex((x) => x.id === e.id);
  const nextEp = idx >= 0 ? list[idx + 1] : undefined;

  const previewConfig =
    s.ok && s.previewRemaining !== null
      ? {
          remaining: s.previewRemaining,
          beat: (action: "start" | "tick" | "pause") => beat({ data: { episodeId: id, action } }),
        }
      : rivePlaybackQuery.data?.success && rivePlaybackQuery.data.previewRemaining !== null
        ? {
            remaining: rivePlaybackQuery.data.previewRemaining,
            beat: (action: "start" | "tick" | "pause") => beat({ data: { episodeId: id, action } }),
          }
        : vidsrcPlaybackQuery.data?.success && vidsrcPlaybackQuery.data.previewRemaining !== null
          ? {
              remaining: vidsrcPlaybackQuery.data.previewRemaining,
              beat: (action: "start" | "tick" | "pause") =>
                beat({ data: { episodeId: id, action } }),
            }
          : scrpHdPlaybackQuery.data?.success && scrpHdPlaybackQuery.data.previewRemaining !== null
            ? {
                remaining: scrpHdPlaybackQuery.data.previewRemaining,
                beat: (action: "start" | "tick" | "pause") =>
                  beat({ data: { episodeId: id, action } }),
              }
            : undefined;

  const sourceSelectorNode = (
    <PlaybackSourceSelector
      sources={availableSources}
      activeSource={effectiveSource}
      onSelectSource={setActiveSource}
    />
  );

  if (effectiveRiveMode) {
    const riveData = rivePlaybackQuery.data;
    if (riveData && !riveData.success && (riveData.code === "PREVIEW_USED" || riveData.code === "PROMO_EXPIRED")) {
      return (
        <Paywall
          title={e.series.title}
          backdrop={e.series.backdrop_url}
          backTo={`/series/${e.series.slug}`}
          variant={riveData.code === "PROMO_EXPIRED" ? "promo-expired" : "preview-ended"}
        />
      );
    }

    const modeLabel =
      effectiveRiveMode === "aggregator"
        ? "Server 2 (Multi)"
        : effectiveRiveMode === "torrent"
          ? "Server 3 (Alt)"
          : "Server 1 (HD)";

    return (
      <RiveStreamEmbedPlayer
        key={`rive-ep-${id}-s${e.season_number}e${e.episode_number}-${effectiveRiveMode}`}
        embedUrl={riveData?.success ? riveData.embedUrl : null}
        allowedOrigin={riveConfigQuery.data?.allowedOrigin}
        modeLabel={modeLabel}
        isResolving={rivePlaybackQuery.isLoading || rivePlaybackQuery.isFetching}
        resolveError={riveData && !riveData.success ? riveData.error : null}
        title={e.series.title}
        subtitle={`S${e.season_number} E${e.episode_number} · ${e.title}`}
        poster={toCdnAssetUrl(e.thumbnail_url || e.series.backdrop_url)}
        backTo={`/series/${e.series.slug}`}
        headerActions={sourceSelectorNode}
        onFallbackToPrimary={s.ok ? () => setActiveSource("primary") : undefined}
        primaryLabel={primaryProviderLabel}
        preview={previewConfig}
        next={nextEp ? { label: `E${nextEp.episode_number} · ${nextEp.title}`, episodeId: nextEp.id } : undefined}
      />
    );
  }

  if (effectiveVidSrc) {
    const vidsrcData = vidsrcPlaybackQuery.data;
    if (
      vidsrcData &&
      !vidsrcData.success &&
      (vidsrcData.code === "PREVIEW_USED" || vidsrcData.code === "PROMO_EXPIRED")
    ) {
      return (
        <Paywall
          title={e.series.title}
          backdrop={e.series.backdrop_url}
          backTo={`/series/${e.series.slug}`}
          variant={vidsrcData.code === "PROMO_EXPIRED" ? "promo-expired" : "preview-ended"}
        />
      );
    }

    return (
      <RiveStreamEmbedPlayer
        key={`vidsrc-ep-${id}-s${e.season_number}e${e.episode_number}`}
        provider="vidsrc"
        embedUrl={vidsrcData?.success ? vidsrcData.embedUrl : null}
        allowedOrigin={vidsrcConfigQuery.data?.allowedOrigin}
        supportsPlayerEvents={vidsrcConfigQuery.data?.supportsPlayerEvents}
        modeLabel="Server 4 (HD)"
        isResolving={vidsrcPlaybackQuery.isLoading || vidsrcPlaybackQuery.isFetching}
        resolveError={vidsrcData && !vidsrcData.success ? vidsrcData.error : null}
        title={e.series.title}
        subtitle={`S${e.season_number} E${e.episode_number} · ${e.title}`}
        poster={toCdnAssetUrl(e.thumbnail_url || e.series.backdrop_url)}
        backTo={`/series/${e.series.slug}`}
        headerActions={sourceSelectorNode}
        onFallbackToPrimary={s.ok ? () => setActiveSource("primary") : undefined}
        primaryLabel={primaryProviderLabel}
        onProgress={save}
        preview={previewConfig}
        next={nextEp ? { label: `E${nextEp.episode_number} · ${nextEp.title}`, episodeId: nextEp.id } : undefined}
      />
    );
  }

  if (effectiveScrpHd) {
    const scrpData = scrpHdPlaybackQuery.data;
    if (
      scrpData &&
      !scrpData.success &&
      (scrpData.code === "PREVIEW_USED" || scrpData.code === "PROMO_EXPIRED")
    ) {
      return (
        <Paywall
          title={e.series.title}
          backdrop={e.series.backdrop_url}
          backTo={`/series/${e.series.slug}`}
          variant={scrpData.code === "PROMO_EXPIRED" ? "promo-expired" : "preview-ended"}
        />
      );
    }

    if (scrpHdPlaybackQuery.isLoading || (scrpHdPlaybackQuery.isFetching && !scrpData)) {
      return (
        <PlayerLoading
          backdrop={e.thumbnail_url || e.series.backdrop_url || e.series.poster_url}
          title={e.series.title}
          subtitle={`S${e.season_number} E${e.episode_number} · ${e.title}`}
          backTo={`/series/${e.series.slug}`}
          stage="Resolving Scrp HD episode stream…"
        />
      );
    }

    if (!scrpData || !scrpData.success || !scrpData.primaryUrl) {
      const scrpError =
        scrpData && !scrpData.success
          ? scrpData.error
          : "No browser-playable stream was returned by Scrp HD for this episode.";
      return (
        <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center px-6 text-center">
          <div className="mb-4">{sourceSelectorNode}</div>
          <p className="text-base font-medium text-foreground">Scrp HD stream unavailable</p>
          <p className="mt-1.5 text-sm text-muted-foreground">{scrpError}</p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            <Button
              variant="hero"
              disabled={scrpHdPlaybackQuery.isFetching}
              onClick={() => void scrpHdPlaybackQuery.refetch()}
            >
              <RefreshCw className={`size-4 ${scrpHdPlaybackQuery.isFetching ? "animate-spin" : ""}`} />
              {scrpHdPlaybackQuery.isFetching ? "Retrying…" : "Retry Scrp HD"}
            </Button>
            {s.ok && (
              <Button variant="secondary" onClick={() => setActiveSource("primary")}>
                Switch to {primaryProviderLabel}
              </Button>
            )}
            <Button asChild variant="glass">
              <Link to="/series/$slug" params={{ slug: e.series.slug }}>
                Back to series
              </Link>
            </Button>
          </div>
        </div>
      );
    }

    const scrpFallbacks = scrpData.sources
      .filter((item) => item.playableInBrowser && item.url !== scrpData.primaryUrl)
      .map((item) => item.url);
    const primarySubtitle = scrpData.subtitles[0];

    return (
      <VideoPlayer
        key={`scrphd-ep-${id}-s${e.season_number}e${e.episode_number}-${scrpData.primaryUrl}`}
        src={scrpData.primaryUrl}
        fallbackUrls={scrpFallbacks}
        title={e.series.title}
        subtitle={`S${e.season_number} E${e.episode_number} · ${e.title} · Scrp HD`}
        poster={toCdnAssetUrl(e.thumbnail_url || e.series.backdrop_url)}
        startAt={pipResumeAt ?? (s.ok ? s.resumePosition ?? 0 : 0)}
        subtitleUrl={primarySubtitle?.url ?? (s.ok ? s.subtitleUrl : undefined)}
        subtitleLabel={primarySubtitle?.label ?? (s.ok ? s.subtitleLabel : undefined)}
        onProgress={save}
        backTo={`/series/${e.series.slug}`}
        watchUrl={watchUrl}
        preview={previewConfig}
        next={nextEp ? { label: `E${nextEp.episode_number} · ${nextEp.title}`, episodeId: nextEp.id } : undefined}
        headerActions={sourceSelectorNode}
      />
    );
  }

  if (!s.ok) return <div className="p-20 text-center">This episode isn&apos;t available to stream yet.</div>;

  if (s.embedUrl) {
    return (
      <BunnyStreamPlayer
        key={id}
        embedUrl={s.embedUrl}
        title={e.series.title}
        subtitle={`S${e.season_number} E${e.episode_number} · ${e.title}`}
        poster={toCdnAssetUrl(e.thumbnail_url || e.series.backdrop_url)}
        startAt={s.resumePosition ?? 0}
        onProgress={save}
        backTo={`/series/${e.series.slug}`}
        downloadTarget={downloadTarget}
        preview={previewConfig}
        next={nextEp ? { label: `E${nextEp.episode_number} · ${nextEp.title}`, episodeId: nextEp.id } : undefined}
        headerActions={sourceSelectorNode}
      />
    );
  }

  return (
    <VideoPlayer
      key={id}
      src={s.url}
      fallbackUrl={s.fallbackUrl}
      alternateAudioSources={s.alternateAudioSources}
      title={e.series.title}
      subtitle={`S${e.season_number} E${e.episode_number} · ${e.title}`}
      poster={toCdnAssetUrl(e.thumbnail_url || e.series.backdrop_url)}
      startAt={pipResumeAt ?? s.resumePosition ?? 0}
      subtitleUrl={s.subtitleUrl}
      subtitleLabel={s.subtitleLabel}
      onProgress={save}
      onSourceExpired={handleSourceExpired}
      backTo={`/series/${e.series.slug}`}
      watchUrl={watchUrl}
      downloadTarget={downloadTarget}
      preview={previewConfig}
      next={nextEp ? { label: `E${nextEp.episode_number} · ${nextEp.title}`, episodeId: nextEp.id } : undefined}
      telemetryContext={telemetryContext}
      headerActions={sourceSelectorNode}
    />
  );
}
