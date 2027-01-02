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
import { fetchCatalogEpisodeById } from "@/lib/catalog.functions";
import { buildEpisodeItemKey } from "@/lib/watch-history";

const episodeDetailQuery = (id: string) =>
  queryOptions({
    queryKey: ["episode", id],
    staleTime: 1000 * 60 * 2,
    gcTime: 1000 * 60 * 15,
    refetchOnWindowFocus: false,
    queryFn: async () => fetchCatalogEpisodeById({ data: { id } }).catch(() => null),
  });

type WatchEpisodeSearch = {
  start?: number | undefined;
};

export const Route = createFileRoute("/_authenticated/watch/episode/$id")({
  validateSearch: (s: Record<string, unknown>): WatchEpisodeSearch => {
    const startVal = Number(s["start"]);
    return {
      start: Number.isFinite(startVal) && startVal >= 0 ? Math.floor(startVal) : undefined,
    };
  },
  loader: ({ context, params }) => {
    preconnectKnownVideoCdn();
    void context.queryClient.prefetchQuery(episodeDetailQuery(params.id)).catch(() => null);
    if (typeof window !== "undefined") {
      void context.queryClient
        .prefetchQuery({
          queryKey: ["stream-ep", params.id, 0],
          staleTime: 240_000,
          gcTime: 360_000,
          queryFn: async () => {
            const deviceId = await getOrCreateWebDeviceId();
            return getStream({ data: { episodeId: params.id, deviceId } });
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
  component: WatchEpisode,
});

function WatchEpisode() {
  const { id } = Route.useParams();
  const search = Route.useSearch();
  const { userId } = Route.useRouteContext();
  const forceStartFromBeginning = search.start === 0;
  const navigate = useNavigate();
  const fetchStream = useServerFn(getStream);
  const beat = useServerFn(previewHeartbeat);
  const authRedirectedRef = useRef(false);
  const autoRefreshCountRef = useRef(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const { session: activePlayerSession, openPlayer } = useMiniPlayer();
  const watchUrl = `/watch/episode/${encodeURIComponent(id)}`;
  const sessionId = `episode:${id}`;
  const isSameActivePlayer = activePlayerSession?.sessionId === sessionId;
  const clickStartedAtRef = useRef<number | undefined>(undefined);
  const [clientStreamFetchMs, setClientStreamFetchMs] = useState<number | undefined>(undefined);

  useEffect(() => {
    preconnectKnownVideoCdn();
    clickStartedAtRef.current = consumePlayClickStart();
    autoRefreshCountRef.current = 0;
    authRedirectedRef.current = false;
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
        const deviceId = await getOrCreateWebDeviceId();
        const res = await fetchStream({
          data: {
            episodeId: id,
            deviceId,
            ...(refreshNonce > 0 ? { forceRefresh: true } : {}),
          },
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

  const e = ep.data;
  const s = stream.data;
  const seriesSlug = e?.series?.slug;
  const backTo = seriesSlug ? `/series/${seriesSlug}` : "/series";
  const seriesTitle = e?.series?.title || "Episode";
  const epSubtitle = e ? `S${e.season_number} E${e.episode_number} · ${e.title}` : undefined;
  const poster = toCdnAssetUrl(e?.thumbnail_url || e?.series?.backdrop_url);
  const seriesPoster = toCdnAssetUrl(e?.series?.poster_url || e?.series?.backdrop_url || e?.thumbnail_url);

  const nextEp = useMemo(() => {
    const list = [...(e?.series?.episodes ?? [])].sort(
      (a, b) => a.season_number - b.season_number || a.episode_number - b.episode_number,
    );
    const idx = e ? list.findIndex((x) => x.id === e.id) : -1;
    return idx >= 0 ? list[idx + 1] : undefined;
  }, [e]);

  const episodeItemKey = buildEpisodeItemKey(id);
  const watchHistoryMeta = useMemo<WatchHistorySessionMeta>(
    () => ({
      itemKey: episodeItemKey,
      mediaType: "episode",
      catalog: "translated",
      contentId: id,
      seriesKey: seriesSlug ? `series:${seriesSlug}` : e?.series?.id ? `series_id:${e.series.id}` : null,
      seriesSlug: seriesSlug ?? null,
      seriesTitle,
      title: seriesTitle,
      episodeTitle: e?.title ?? null,
      posterUrl: seriesPoster || poster || null,
      thumbnailUrl: poster || seriesPoster || null,
      watchUrl,
      detailUrl: backTo,
      seasonNumber: e?.season_number ?? null,
      episodeNumber: e?.episode_number ?? null,
      nextEpisode: nextEp
        ? {
            watchUrl: `/watch/episode/${encodeURIComponent(nextEp.id)}`,
            title: nextEp.title || `Episode ${nextEp.episode_number}`,
            seasonNumber: nextEp.season_number,
            episodeNumber: nextEp.episode_number,
            episodeId: nextEp.id,
            thumbnailUrl: toCdnAssetUrl(e?.series?.backdrop_url || e?.series?.poster_url) || null,
          }
        : null,
    }),
    [episodeItemKey, id, seriesSlug, e, seriesTitle, seriesPoster, poster, watchUrl, backTo, nextEp],
  );

  const previewConfig = useMemo(
    () =>
      s?.ok && s.previewRemaining !== null
        ? {
            remaining: s.previewRemaining,
            beat: (action: "start" | "tick" | "pause") => beat({ data: { episodeId: id, action } }),
          }
        : undefined,
    [s, beat, id],
  );

  const resolvedStartAt = useMemo(() => {
    if (forceStartFromBeginning) return 0;
    const localResume = getResumePositionForKey(episodeItemKey);
    const serverResume = s?.ok ? s.resumePosition ?? 0 : 0;
    if (localResume !== null) return localResume;
    return serverResume;
  }, [forceStartFromBeginning, episodeItemKey, s]);

  useEffect(() => {
    if (!s?.ok || s.embedUrl) return;
    openPlayer({
      sessionId,
      src: s.url,
      fallbackUrl: s.fallbackUrl,
      alternateAudioSources: s.alternateAudioSources,
      title: seriesTitle,
      subtitle: epSubtitle,
      poster,
      startAt: resolvedStartAt,
      subtitleUrl: s.subtitleUrl,
      subtitleLabel: s.subtitleLabel,
      onProgress: save,
      onSourceExpired: handleSourceExpired,
      backTo,
      watchUrl,
      downloadTarget,
      preview: previewConfig,
      next: nextEp
        ? {
            label: `S${nextEp.season_number} E${nextEp.episode_number} · ${nextEp.title}`,
            episodeId: nextEp.id,
          }
        : undefined,
      telemetryContext,
      watchHistoryMeta,
      forceStartFromBeginning,
    });
  }, [
    s,
    openPlayer,
    sessionId,
    seriesTitle,
    epSubtitle,
    poster,
    resolvedStartAt,
    save,
    handleSourceExpired,
    backTo,
    watchUrl,
    downloadTarget,
    previewConfig,
    nextEp,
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
        backdrop={ep.data?.thumbnail_url || ep.data?.series?.backdrop_url || ep.data?.series?.poster_url}
        title={ep.data?.series?.title}
        subtitle={ep.data ? `S${ep.data.season_number} E${ep.data.episode_number} · ${ep.data.title}` : undefined}
        backTo={ep.data?.series?.slug ? `/series/${ep.data.series.slug}` : "/series"}
        stage="Session expired — redirecting to sign in…"
      />
    );
  }

  if (stream.isLoading || (!stream.data?.ok && !ep.data && ep.isLoading)) {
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

  if (!s?.ok && (!e || !e.series) && !ep.isLoading) {
    return <div className="p-20 text-center">Episode not found. <Link to="/series" className="text-primary">Browse series</Link></div>;
  }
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
            {seriesSlug ? (
              <Link to="/series/$slug" params={{ slug: seriesSlug }}>
                Back to series
              </Link>
            ) : (
              <Link to="/series">Back to series</Link>
            )}
          </Button>
        </div>
      </div>
    );
  }
  if (!s.ok && (s.reason === "preview-used" || s.reason === "promo-expired")) {
    return (
      <Paywall
        title={seriesTitle}
        backdrop={e?.series?.backdrop_url ?? ""}
        backTo={backTo}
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
        : "This episode isn't available to stream yet.";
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
                  movieId: id,
                  title: ep.data?.series?.title,
                });
                await supabase.auth.signOut({ scope: "local" }).catch(() => null);
                void navigate({
                  to: "/auth",
                  search: buildAuthRedirectSearch({
                    redirect: watchUrl,
                    movieId: id,
                    title: ep.data?.series?.title,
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
            {seriesSlug ? (
              <Link to="/series/$slug" params={{ slug: seriesSlug }}>
                Back to series
              </Link>
            ) : (
              <Link to="/series">Back to series</Link>
            )}
          </Button>
        </div>
      </div>
    );
  }

  if (s.embedUrl) {
    return (
      <BunnyStreamPlayer
        key={id}
        embedUrl={s.embedUrl}
        title={seriesTitle}
        subtitle={epSubtitle}
        poster={poster}
        startAt={resolvedStartAt}
        onProgress={save}
        backTo={backTo}
        downloadTarget={downloadTarget}
        preview={previewConfig}
        watchHistoryMeta={watchHistoryMeta}
        next={nextEp ? { label: `S${nextEp.season_number} E${nextEp.episode_number} · ${nextEp.title}`, episodeId: nextEp.id } : undefined}
      />
    );
  }

  return <div className="fixed inset-0 bg-black" aria-hidden="true" />;
}
