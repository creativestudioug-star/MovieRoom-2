import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { getMoviePreview, movieQuery } from "@/lib/catalog";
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

export const Route = createFileRoute("/_authenticated/watch/$slug")({
  loader: ({ context, params }) => {
    preconnectKnownVideoCdn();
    void context.queryClient.prefetchQuery(movieQuery(params.slug)).catch(() => null);
    const cachedMovie = getMoviePreview(params.slug);
    const verifiedMovieId =
      cachedMovie?.slug === params.slug && cachedMovie.id ? cachedMovie.id : null;
    void context.queryClient
      .prefetchQuery({
        queryKey: ["stream", params.slug, 0],
        staleTime: 240_000,
        gcTime: 360_000,
        queryFn: () =>
          getStream({
            data: verifiedMovieId
              ? { movieId: verifiedMovieId, movieSlug: params.slug }
              : { movieSlug: params.slug },
          }),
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
  component: WatchMovie,
});

function WatchMovie() {
  const { slug } = Route.useParams();
  const { userId } = Route.useRouteContext();
  const navigate = useNavigate();
  const fetchStream = useServerFn(getStream);
  const beat = useServerFn(previewHeartbeat);
  const authRedirectedRef = useRef(false);
  const autoRefreshCountRef = useRef(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const { consumeResumeHandoff } = useMiniPlayer();
  const watchUrl = `/watch/${encodeURIComponent(slug)}`;
  const pipResumeAt = useMemo(() => consumeResumeHandoff(watchUrl), [consumeResumeHandoff, watchUrl]);
  const clickStartedAtRef = useRef<number | undefined>(undefined);
  const [clientStreamFetchMs, setClientStreamFetchMs] = useState<number | undefined>(undefined);
  const [activeSource, setActiveSource] = useState<PlaybackSourceId>("primary");

  useEffect(() => {
    preconnectKnownVideoCdn();
    clickStartedAtRef.current = consumePlayClickStart();
    authRedirectedRef.current = false;
    autoRefreshCountRef.current = 0;
    setRefreshNonce(0);
    setClientStreamFetchMs(undefined);
    setActiveSource("primary");
  }, [slug]);

  const { data: movie, isLoading } = useQuery({
    ...movieQuery(slug),
    placeholderData: () => getMoviePreview(slug),
  });
  const canonicalMovieId = movie?.slug === slug && movie.id ? movie.id : null;
  const stream = useQuery({
    queryKey: ["stream", slug, refreshNonce],
    staleTime: 240_000,
    gcTime: 360_000,
    retry: (failureCount, error) => !isUnauthorizedAuthError(error) && failureCount < 1,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () => {
      const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
      logPlaybackStage({
        stage: "stream_api_start",
        title: slug,
        detail: { route: "watch.$slug", refreshNonce },
      });
      try {
        const res = await fetchStream({
          data: canonicalMovieId
            ? {
                movieId: canonicalMovieId,
                movieSlug: slug,
                ...(refreshNonce > 0 ? { forceRefresh: true } : {}),
              }
            : { movieSlug: slug, ...(refreshNonce > 0 ? { forceRefresh: true } : {}) },
        });
        if (res.ok && res.url.startsWith("https://")) {
          preconnectMediaOrigin(res.url, { cors: res.videoFormat === "hls" });
        }
        const elapsed = Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0));
        setClientStreamFetchMs(res.ok && typeof res.resolveMs === "number" ? Math.max(elapsed, res.resolveMs) : elapsed);
        if (res.ok) {
          logPlaybackStage({
            stage: "stream_api_resolved",
            title: res.title || slug,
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
            title: slug,
            elapsedMs: elapsed,
            level: "warn",
            detail: { ok: false, reason: res.reason },
          });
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
          title: slug,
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
  const resolvedMovieUuid = movie?.id ?? (stream.data?.ok ? stream.data.movieId : undefined);
  const downloadTarget = useMemo(
    () => (resolvedMovieUuid ? { movieId: resolvedMovieUuid } : undefined),
    [resolvedMovieUuid],
  );
  const save = useSaveProgress(userId, { movieId: resolvedMovieUuid });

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
    const destination = `/watch/${encodeURIComponent(slug)}`;
    savePendingAuthIntent({
      redirect: destination,
      movieId: movie?.id,
      title: movie?.title,
    });
    void supabase.auth.signOut({ scope: "local" }).catch(() => null);
    void navigate({
      to: "/auth",
      search: buildAuthRedirectSearch({
        redirect: destination,
        movieId: movie?.id,
        title: movie?.title,
      }),
      replace: true,
    });
  }, [isAuthErr, slug, movie?.id, movie?.title, navigate]);

  const movieTmdbId =
    typeof (movie as { tmdb_id?: number | null } | null | undefined)?.tmdb_id === "number"
      ? (movie as { tmdb_id?: number | null }).tmdb_id ?? null
      : null;
  const hasTmdbAltSources = typeof movieTmdbId === "number" && movieTmdbId > 0;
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
        contentType: "movie",
        tmdbId: movieTmdbId,
        riveConfig: riveConfigQuery.data,
        vidsrcConfig: vidsrcConfigQuery.data,
        scrpHdConfig: scrpHdConfigQuery.data,
      }),
    [
      movieTmdbId,
      primaryProviderLabel,
      riveConfigQuery.data,
      scrpHdConfigQuery.data,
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
  const rivePlaybackQuery = useRiveStreamPlayback({
    enabled: selectedRiveMode !== null,
    type: "movie",
    tmdbId: movieTmdbId,
    mode: selectedRiveMode,
    movieId: movie?.id,
  });
  const vidsrcPlaybackQuery = useVidSrcPlayback({
    enabled: selectedVidSrc,
    type: "movie",
    tmdbId: movieTmdbId,
    movieId: movie?.id,
    autoplay: vidsrcConfigQuery.data?.isCustomDomain ? true : undefined,
    startAt: pipResumeAt ?? (stream.data?.ok ? stream.data.resumePosition ?? undefined : undefined),
    dsLang: "en",
    subUrl: stream.data?.ok ? stream.data.subtitleUrl : undefined,
    subLabel: stream.data?.ok ? stream.data.subtitleLabel : undefined,
  });
  const scrpHdPlaybackQuery = useScrpHdPlayback({
    enabled: selectedScrpHd,
    type: "movie",
    tmdbId: movieTmdbId,
    title: movie?.title,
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
      mediaType: "movie" as const,
      streamFetchMs:
        clientStreamFetchMs ?? (stream.data?.ok ? stream.data.resolveMs : undefined),
      clickStartedAt: clickStartedAtRef.current,
    }),
    [clientStreamFetchMs, stream.data],
  );

  if (isAuthErr) {
    return (
      <PlayerLoading
        backdrop={movie?.backdrop_url || movie?.poster_url}
        title={movie?.title}
        subtitle={movie ? `${movie.release_year} · ${movie.age_rating}` : undefined}
        backTo={movie ? `/movie/${movie.slug}` : "/movies"}
        stage="Session expired — redirecting to sign in…"
      />
    );
  }

  if (stream.isLoading || (!movie && isLoading && !stream.data?.ok)) {
    return (
      <PlayerLoading
        backdrop={movie?.backdrop_url || movie?.poster_url}
        title={movie?.title}
        subtitle={movie ? `${movie.release_year} · ${movie.age_rating}` : undefined}
        backTo={movie ? `/movie/${movie.slug}` : "/movies"}
        stage={stream.isLoading ? "Resolving video stream…" : "Loading movie details…"}
      />
    );
  }
  const s = stream.data;
  if (!movie && (!s || !s.ok)) {
    return <div className="p-20 text-center">Movie not found. <Link to="/" className="text-primary">Go home</Link></div>;
  }
  const displayTitle =
    movie?.title ??
    (s?.ok && s.title ? s.title : slug.replace(/-mw-\d+$/i, "").replace(/-/g, " "));
  const displaySlug = movie?.slug ?? slug;
  const displaySubtitle = movie ? `${movie.release_year} · ${movie.age_rating}` : undefined;
  const displayPoster = movie ? toCdnAssetUrl(movie.backdrop_url || movie.poster_url) : undefined;
  if (stream.error || !s) {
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
            <Link to="/movie/$slug" params={{ slug: displaySlug }}>
              Back to movie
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
        title={displayTitle}
        backdrop={movie?.backdrop_url || movie?.poster_url}
        backTo={`/movie/${displaySlug}`}
        variant={s.reason === "promo-expired" ? "promo-expired" : "preview-ended"}
      />
    );
  }

  // If primary stream failed/missing but RiveStream, VidSrc, or Scrp HD is enabled & matched for this movie, allow switching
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
        : "This title isn't available to stream yet.";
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
            <Link to="/movie/$slug" params={{ slug: displaySlug }}>
              Back to movie
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  const previewConfig =
    s.ok && s.previewRemaining !== null
      ? {
          remaining: s.previewRemaining,
          beat: (action: "start" | "tick" | "pause") =>
            beat({ data: { ...(resolvedMovieUuid ? { movieId: resolvedMovieUuid } : {}), action } }),
        }
      : rivePlaybackQuery.data?.success && rivePlaybackQuery.data.previewRemaining !== null
        ? {
            remaining: rivePlaybackQuery.data.previewRemaining,
            beat: (action: "start" | "tick" | "pause") =>
              beat({ data: { ...(resolvedMovieUuid ? { movieId: resolvedMovieUuid } : {}), action } }),
          }
        : vidsrcPlaybackQuery.data?.success && vidsrcPlaybackQuery.data.previewRemaining !== null
          ? {
              remaining: vidsrcPlaybackQuery.data.previewRemaining,
              beat: (action: "start" | "tick" | "pause") =>
                beat({
                  data: { ...(resolvedMovieUuid ? { movieId: resolvedMovieUuid } : {}), action },
                }),
            }
          : scrpHdPlaybackQuery.data?.success && scrpHdPlaybackQuery.data.previewRemaining !== null
            ? {
                remaining: scrpHdPlaybackQuery.data.previewRemaining,
                beat: (action: "start" | "tick" | "pause") =>
                  beat({
                    data: { ...(resolvedMovieUuid ? { movieId: resolvedMovieUuid } : {}), action },
                  }),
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
          title={displayTitle}
          backdrop={movie?.backdrop_url || movie?.poster_url}
          backTo={`/movie/${displaySlug}`}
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
        key={`rive-${displaySlug}-${effectiveRiveMode}`}
        embedUrl={riveData?.success ? riveData.embedUrl : null}
        allowedOrigin={riveConfigQuery.data?.allowedOrigin}
        modeLabel={modeLabel}
        isResolving={rivePlaybackQuery.isLoading || rivePlaybackQuery.isFetching}
        resolveError={riveData && !riveData.success ? riveData.error : null}
        title={displayTitle}
        subtitle={displaySubtitle}
        poster={displayPoster}
        backTo={`/movie/${displaySlug}`}
        headerActions={sourceSelectorNode}
        onFallbackToPrimary={s.ok ? () => setActiveSource("primary") : undefined}
        primaryLabel={primaryProviderLabel}
        preview={previewConfig}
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
          title={displayTitle}
          backdrop={movie?.backdrop_url || movie?.poster_url}
          backTo={`/movie/${displaySlug}`}
          variant={vidsrcData.code === "PROMO_EXPIRED" ? "promo-expired" : "preview-ended"}
        />
      );
    }

    return (
      <RiveStreamEmbedPlayer
        key={`vidsrc-${displaySlug}`}
        provider="vidsrc"
        embedUrl={vidsrcData?.success ? vidsrcData.embedUrl : null}
        allowedOrigin={vidsrcConfigQuery.data?.allowedOrigin}
        supportsPlayerEvents={vidsrcConfigQuery.data?.supportsPlayerEvents}
        modeLabel="Server 4 (HD)"
        isResolving={vidsrcPlaybackQuery.isLoading || vidsrcPlaybackQuery.isFetching}
        resolveError={vidsrcData && !vidsrcData.success ? vidsrcData.error : null}
        title={displayTitle}
        subtitle={displaySubtitle}
        poster={displayPoster}
        backTo={`/movie/${displaySlug}`}
        headerActions={sourceSelectorNode}
        onFallbackToPrimary={s.ok ? () => setActiveSource("primary") : undefined}
        primaryLabel={primaryProviderLabel}
        onProgress={save}
        preview={previewConfig}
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
          title={displayTitle}
          backdrop={movie?.backdrop_url || movie?.poster_url}
          backTo={`/movie/${displaySlug}`}
          variant={scrpData.code === "PROMO_EXPIRED" ? "promo-expired" : "preview-ended"}
        />
      );
    }

    if (scrpHdPlaybackQuery.isLoading || (scrpHdPlaybackQuery.isFetching && !scrpData)) {
      return (
        <PlayerLoading
          backdrop={movie?.backdrop_url || movie?.poster_url}
          title={displayTitle}
          subtitle={displaySubtitle}
          backTo={`/movie/${displaySlug}`}
          stage="Resolving Scrp HD stream…"
        />
      );
    }

    if (!scrpData || !scrpData.success || !scrpData.primaryUrl) {
      const scrpError =
        scrpData && !scrpData.success
          ? scrpData.error
          : "No browser-playable stream was returned by Scrp HD for this title.";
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
              <Link to="/movie/$slug" params={{ slug: displaySlug }}>
                Back to movie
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
        key={`scrphd-${displaySlug}-${scrpData.primaryUrl}`}
        src={scrpData.primaryUrl}
        fallbackUrls={scrpFallbacks}
        movieId={resolvedMovieUuid}
        title={displayTitle}
        subtitle={displaySubtitle ? `${displaySubtitle} · Scrp HD` : "Scrp HD"}
        poster={displayPoster}
        startAt={pipResumeAt ?? (s.ok ? s.resumePosition ?? 0 : 0)}
        subtitleUrl={primarySubtitle?.url ?? (s.ok ? s.subtitleUrl : undefined)}
        subtitleLabel={primarySubtitle?.label ?? (s.ok ? s.subtitleLabel : undefined)}
        onProgress={save}
        backTo={`/movie/${displaySlug}`}
        watchUrl={watchUrl}
        preview={previewConfig}
        headerActions={sourceSelectorNode}
      />
    );
  }

  if (!s.ok) return <div className="p-20 text-center">This title isn&apos;t available to stream yet.</div>;

  if (s.embedUrl) {
    return (
      <BunnyStreamPlayer
        key={displaySlug}
        embedUrl={s.embedUrl}
        title={displayTitle}
        subtitle={displaySubtitle}
        poster={displayPoster}
        startAt={s.resumePosition ?? 0}
        onProgress={save}
        backTo={`/movie/${displaySlug}`}
        downloadTarget={downloadTarget}
        preview={previewConfig}
        headerActions={sourceSelectorNode}
      />
    );
  }

  return (
    <VideoPlayer
      key={displaySlug}
      src={s.url}
      fallbackUrl={s.fallbackUrl}
      fallbackUrls={s.fallbackUrls}
      movieId={resolvedMovieUuid}
      externalMovieId={s.externalMovieId}
      alternateAudioSources={s.alternateAudioSources}
      title={displayTitle}
      subtitle={displaySubtitle}
      poster={displayPoster}
      startAt={pipResumeAt ?? s.resumePosition ?? 0}
      subtitleUrl={s.subtitleUrl}
      subtitleLabel={s.subtitleLabel}
      onProgress={save}
      onSourceExpired={handleSourceExpired}
      backTo={`/movie/${displaySlug}`}
      watchUrl={watchUrl}
      downloadTarget={downloadTarget}
      preview={previewConfig}
      telemetryContext={telemetryContext}
      headerActions={sourceSelectorNode}
    />
  );
}
