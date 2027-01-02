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
import { getOrCreateWebDeviceId } from "@/lib/web-device-id";
import {
  buildAuthRedirectSearch,
  isUnauthorizedAuthError,
  savePendingAuthIntent,
} from "@/lib/auth-guard";
import { BunnyStreamPlayer } from "@/components/ms/BunnyStreamPlayer";
import { Paywall, PlayerLoading } from "@/components/ms/WatchGate";
import { useSaveProgress } from "@/hooks/use-progress";
import { useMiniPlayer, type WatchHistorySessionMeta } from "@/hooks/use-mini-player";
import { getResumePositionForKey } from "@/hooks/use-watch-history";
import { buildMovieItemKey } from "@/lib/watch-history";

type WatchMovieSearch = {
  start?: number | undefined;
};

export const Route = createFileRoute("/_authenticated/watch/$slug")({
  validateSearch: (s: Record<string, unknown>): WatchMovieSearch => {
    const startVal = Number(s["start"]);
    return {
      start: Number.isFinite(startVal) && startVal >= 0 ? Math.floor(startVal) : undefined,
    };
  },
  loader: ({ context, params }) => {
    preconnectKnownVideoCdn();
    void context.queryClient.prefetchQuery(movieQuery(params.slug)).catch(() => null);
    const cachedMovie = getMoviePreview(params.slug);
    const verifiedMovieId =
      cachedMovie?.slug === params.slug && cachedMovie.id ? cachedMovie.id : null;
    if (typeof window !== "undefined") {
      void context.queryClient
        .prefetchQuery({
          queryKey: ["stream", params.slug, 0],
          staleTime: 240_000,
          gcTime: 360_000,
          queryFn: async () => {
            const deviceId = await getOrCreateWebDeviceId();
            return getStream({
              data: verifiedMovieId
                ? { movieId: verifiedMovieId, movieSlug: params.slug, deviceId }
                : { movieSlug: params.slug, deviceId },
            });
          },
        })
        .catch(() => null);
    }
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
  const search = Route.useSearch();
  const { userId } = Route.useRouteContext();
  const navigate = useNavigate();
  const fetchStream = useServerFn(getStream);
  const beat = useServerFn(previewHeartbeat);
  const authRedirectedRef = useRef(false);
  const autoRefreshCountRef = useRef(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const { session: activePlayerSession, openPlayer } = useMiniPlayer();
  const watchUrl = `/watch/${encodeURIComponent(slug)}`;
  const sessionId = `movie:${slug}`;
  const isSameActivePlayer = activePlayerSession?.sessionId === sessionId;
  const forceStartFromBeginning = search.start === 0;
  const clickStartedAtRef = useRef<number | undefined>(undefined);
  const [clientStreamFetchMs, setClientStreamFetchMs] = useState<number | undefined>(undefined);

  useEffect(() => {
    preconnectKnownVideoCdn();
    clickStartedAtRef.current = consumePlayClickStart();
    authRedirectedRef.current = false;
    autoRefreshCountRef.current = 0;
    setRefreshNonce(0);
    setClientStreamFetchMs(undefined);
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
        const deviceId = await getOrCreateWebDeviceId();
        const res = await fetchStream({
          data: canonicalMovieId
            ? {
                movieId: canonicalMovieId,
                movieSlug: slug,
                deviceId,
                ...(refreshNonce > 0 ? { forceRefresh: true } : {}),
              }
            : {
                movieSlug: slug,
                deviceId,
                ...(refreshNonce > 0 ? { forceRefresh: true } : {}),
              },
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

  const s = stream.data;
  const displayTitle =
    movie?.title ??
    (s?.ok && s.title ? s.title : slug.replace(/-mw-\d+$/i, "").replace(/-/g, " "));
  const displaySlug = movie?.slug ?? slug;
  const displaySubtitle = movie ? `${movie.release_year} · ${movie.age_rating}` : undefined;
  const displayPoster = movie ? toCdnAssetUrl(movie.backdrop_url || movie.poster_url) : undefined;
  const cardPoster = movie ? toCdnAssetUrl(movie.poster_url || movie.backdrop_url) : undefined;
  const movieItemKey = buildMovieItemKey(displaySlug);

  const watchHistoryMeta = useMemo<WatchHistorySessionMeta>(
    () => ({
      itemKey: movieItemKey,
      mediaType: "movie",
      catalog: "translated",
      contentId: resolvedMovieUuid ?? null,
      slug: displaySlug,
      title: displayTitle,
      posterUrl: cardPoster ?? displayPoster ?? null,
      thumbnailUrl: displayPoster ?? cardPoster ?? null,
      watchUrl,
      detailUrl: `/movie/${encodeURIComponent(displaySlug)}`,
    }),
    [movieItemKey, resolvedMovieUuid, displaySlug, displayTitle, cardPoster, displayPoster, watchUrl],
  );

  const previewConfig = useMemo(
    () =>
      s?.ok && s.previewRemaining !== null
        ? {
            remaining: s.previewRemaining,
            beat: (action: "start" | "tick" | "pause") =>
              beat({ data: { ...(resolvedMovieUuid ? { movieId: resolvedMovieUuid } : {}), action } }),
          }
        : undefined,
    [s, beat, resolvedMovieUuid],
  );

  const resolvedStartAt = useMemo(() => {
    if (forceStartFromBeginning) return 0;
    const localResume = getResumePositionForKey(movieItemKey);
    const serverResume = s?.ok ? s.resumePosition ?? 0 : 0;
    if (localResume !== null) return localResume;
    return serverResume;
  }, [forceStartFromBeginning, movieItemKey, s]);

  useEffect(() => {
    if (!s?.ok || s.embedUrl) return;
    openPlayer({
      sessionId,
      src: s.url,
      fallbackUrl: s.fallbackUrl,
      fallbackUrls: s.fallbackUrls,
      movieId: resolvedMovieUuid,
      externalMovieId: s.externalMovieId,
      alternateAudioSources: s.alternateAudioSources,
      title: displayTitle,
      subtitle: displaySubtitle,
      poster: displayPoster,
      startAt: resolvedStartAt,
      subtitleUrl: s.subtitleUrl,
      subtitleLabel: s.subtitleLabel,
      onProgress: save,
      onSourceExpired: handleSourceExpired,
      backTo: `/movie/${displaySlug}`,
      watchUrl,
      downloadTarget,
      preview: previewConfig,
      telemetryContext,
      watchHistoryMeta,
      forceStartFromBeginning,
    });
  }, [
    s,
    openPlayer,
    sessionId,
    resolvedMovieUuid,
    displayTitle,
    displaySubtitle,
    displayPoster,
    resolvedStartAt,
    save,
    handleSourceExpired,
    displaySlug,
    watchUrl,
    downloadTarget,
    previewConfig,
    telemetryContext,
    watchHistoryMeta,
    forceStartFromBeginning,
  ]);

  if (isSameActivePlayer && !s?.embedUrl) {
    return <div className="fixed inset-0 bg-black" aria-hidden="true" />;
  }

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
  if (!movie && (!s || !s.ok)) {
    return <div className="p-20 text-center">Movie not found. <Link to="/" className="text-primary">Go home</Link></div>;
  }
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

  if (!s.ok) {
    const isDeviceDenied = s.reason === "device-denied";
    const errMsg =
      s.reason === "provider-error" || isDeviceDenied
        ? s.message ||
          (isDeviceDenied
            ? "This device is not authorized to stream. Please sign in again on this device."
            : "The video stream server couldn't be reached right now.")
        : "This title isn't available to stream yet.";
    return (
      <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center px-6 text-center">
        <p className="text-base font-medium text-foreground">
          {isDeviceDenied ? "Device authorization required" : "Playback unavailable"}
        </p>
        <p className="mt-1.5 text-sm text-muted-foreground">{errMsg}</p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          {isDeviceDenied && (
            <Button
              variant="hero"
              onClick={async () => {
                savePendingAuthIntent({
                  redirect: watchUrl,
                  movieId: movie?.id,
                  title: movie?.title,
                });
                await supabase.auth.signOut({ scope: "local" }).catch(() => null);
                void navigate({
                  to: "/auth",
                  search: buildAuthRedirectSearch({
                    redirect: watchUrl,
                    movieId: movie?.id,
                    title: movie?.title,
                  }),
                  replace: true,
                });
              }}
            >
              Sign in again
            </Button>
          )}
          {(s.reason === "provider-error" || isDeviceDenied) && (
            <Button
              variant={isDeviceDenied ? "glass" : "hero"}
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

  if (s.embedUrl) {
    return (
      <BunnyStreamPlayer
        key={displaySlug}
        embedUrl={s.embedUrl}
        title={displayTitle}
        subtitle={displaySubtitle}
        poster={displayPoster}
        startAt={resolvedStartAt}
        onProgress={save}
        backTo={`/movie/${displaySlug}`}
        downloadTarget={downloadTarget}
        preview={previewConfig}
        watchHistoryMeta={watchHistoryMeta}
      />
    );
  }

  return <div className="fixed inset-0 bg-black" aria-hidden="true" />;
}
