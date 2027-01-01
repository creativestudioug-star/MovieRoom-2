import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import {
  buildAuthRedirectSearch,
  isUnauthorizedAuthError,
  savePendingAuthIntent,
} from "@/lib/auth-guard";
import { reportPlaybackMetric } from "@/lib/playback-metrics";
import {
  consumePlayClickStart,
  getLocalResumePosition,
  preconnectKnownAxisCdn,
  preconnectMediaOrigin,
  saveLocalResumePosition,
} from "@/lib/stream-warm";
import { previewHeartbeat } from "@/lib/stream.functions";
import {
  fetchAxisTitleDetailsFn,
  getAxisCaptionsFn,
  getAxisPlaybackStreamFn,
} from "@/lib/yocinema-axis.functions";
import { AXIS_NON_TRANSLATED_ENABLED, HIDE_ALL_PUBLIC_CATALOG } from "@/lib/catalog";
import { Paywall, PlayerLoading } from "@/components/ms/WatchGate";
import { useMiniPlayer, type WatchHistorySessionMeta } from "@/hooks/use-mini-player";
import { getResumePositionForKey } from "@/hooks/use-watch-history";
import { buildAxisEpisodeItemKey, buildAxisMovieItemKey } from "@/lib/watch-history";

type WatchTitleSearch = {
  type?: "movie" | "tv" | undefined;
  season?: number | undefined;
  episode?: number | undefined;
  maxEp?: number | undefined;
  back?: string | undefined;
  title?: string | undefined;
  start?: number | undefined;
};

export const Route = createFileRoute("/_authenticated/watch/title/$detailPath")({
  beforeLoad: () => {
    if (HIDE_ALL_PUBLIC_CATALOG || !AXIS_NON_TRANSLATED_ENABLED) {
      throw redirect({ to: "/movies" });
    }
  },
  validateSearch: (s: Record<string, unknown>): WatchTitleSearch => {
    const seasonNum = Number(s["season"]);
    const episodeNum = Number(s["episode"]);
    const maxEpNum = Number(s["maxEp"]);
    const startNum = Number(s["start"]);
    return {
      type: s["type"] === "tv" ? "tv" : "movie",
      season: Number.isFinite(seasonNum) && seasonNum >= 1 ? Math.floor(seasonNum) : undefined,
      episode: Number.isFinite(episodeNum) && episodeNum >= 1 ? Math.floor(episodeNum) : undefined,
      maxEp: Number.isFinite(maxEpNum) && maxEpNum >= 1 ? Math.floor(maxEpNum) : undefined,
      back: typeof s["back"] === "string" && s["back"].trim() ? s["back"].trim() : undefined,
      title: typeof s["title"] === "string" && s["title"].trim() ? s["title"].trim() : undefined,
      start: Number.isFinite(startNum) && startNum >= 0 ? Math.floor(startNum) : undefined,
    };
  },
  loaderDeps: ({ search }) => ({
    type: search.type === "tv" ? ("tv" as const) : ("movie" as const),
    season: search.type === "tv" ? search.season ?? 1 : undefined,
    episode: search.type === "tv" ? search.episode ?? 1 : undefined,
  }),
  loader: ({ context, params, deps }) => {
    preconnectKnownAxisCdn();
    void context.queryClient
      .prefetchQuery({
        queryKey: ["axis-stream", params.detailPath, deps.type, deps.season ?? 0, deps.episode ?? 0, 0],
        staleTime: 60_000,
        gcTime: 90_000,
        queryFn: () =>
          getAxisPlaybackStreamFn({
            data: {
              detailPath: params.detailPath,
              type: deps.type,
              ...(deps.type === "tv" ? { season: deps.season, episode: deps.episode } : {}),
              forceRefresh: false,
            },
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
  component: WatchAxisTitlePage,
});

function buildDownloadFilename(
  title: string,
  type: "movie" | "tv",
  season?: number,
  episode?: number,
  resolution?: number,
): string {
  const safe = title
    .replace(/[^a-zA-Z0-9\s._-]/g, "")
    .trim()
    .replace(/\s+/g, "_")
    .slice(0, 72) || "MovieStream";
  const epTag = type === "tv" && season && episode ? `_S${season}E${episode}` : "";
  const resTag = resolution && resolution > 0 ? `_${resolution}P` : "";
  return `${safe}${epTag}${resTag}.mp4`;
}

function WatchAxisTitlePage() {
  const { detailPath } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const fetchStream = useServerFn(getAxisPlaybackStreamFn);
  const fetchCaptions = useServerFn(getAxisCaptionsFn);
  const fetchDetails = useServerFn(fetchAxisTitleDetailsFn);
  const beat = useServerFn(previewHeartbeat);

  const authRedirectedRef = useRef(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const clickStartedAtRef = useRef<number | undefined>(undefined);
  const [clientStreamFetchMs, setClientStreamFetchMs] = useState<number | undefined>(undefined);

  const { session: activePlayerSession, openPlayer } = useMiniPlayer();
  const isTv = search.type === "tv";
  const season = isTv ? search.season ?? 1 : undefined;
  const episode = isTv ? search.episode ?? 1 : undefined;
  const backDetailPath = search.back || detailPath;
  const backTo = `/title/${encodeURIComponent(backDetailPath)}${isTv && season ? `?season=${season}` : ""}`;
  const resumeKey = isTv ? `tv:${detailPath}:s${season}e${episode}` : `movie:${detailPath}`;
  const sessionId = `axis:${resumeKey}`;
  const isSameActivePlayer = activePlayerSession?.sessionId === sessionId;
  const forceStartFromBeginning = search.start === 0;
  const itemKey = isTv
    ? buildAxisEpisodeItemKey(detailPath, season ?? 1, episode ?? 1)
    : buildAxisMovieItemKey(detailPath);

  const watchUrl = useMemo(() => {
    const qs = new URLSearchParams();
    if (isTv) {
      qs.set("type", "tv");
      qs.set("season", String(season ?? 1));
      qs.set("episode", String(episode ?? 1));
      if (search.maxEp) qs.set("maxEp", String(search.maxEp));
    }
    if (search.back) qs.set("back", search.back);
    if (search.title) qs.set("title", search.title);
    const suffix = qs.toString();
    return `/watch/title/${encodeURIComponent(detailPath)}${suffix ? `?${suffix}` : ""}`;
  }, [detailPath, isTv, season, episode, search.maxEp, search.back, search.title]);

  const initialResumeAt = useMemo(() => {
    if (forceStartFromBeginning) return 0;
    const historyResume = getResumePositionForKey(itemKey);
    if (historyResume !== null && historyResume > 0) return historyResume;
    return getLocalResumePosition(resumeKey) ?? 0;
  }, [forceStartFromBeginning, itemKey, resumeKey]);

  const handleSaveProgress = useCallback(
    (pos: number, dur: number) => {
      saveLocalResumePosition(resumeKey, pos, dur);
    },
    [resumeKey],
  );

  // Reuse cached title details (poster + full seasons list for cross-season S(n+1)E1 auto-offer)
  const detailsQuery = useQuery({
    queryKey: ["axis-details", backDetailPath],
    staleTime: 1000 * 60 * 30,
    refetchOnWindowFocus: false,
    queryFn: () => fetchDetails({ data: { detailPath: backDetailPath } }),
  });

  const autoRefreshCountRef = useRef(0);
  const captionsRetriedRef = useRef(false);

  useEffect(() => {
    preconnectKnownAxisCdn();
    clickStartedAtRef.current = consumePlayClickStart();
    autoRefreshCountRef.current = 0;
    authRedirectedRef.current = false;
    captionsRetriedRef.current = false;
    setRefreshNonce(0);
    setClientStreamFetchMs(undefined);
  }, [detailPath, season, episode]);

  // 1. Request stream first (/api/movie or /api/tv)
  const streamQuery = useQuery({
    queryKey: ["axis-stream", detailPath, isTv ? "tv" : "movie", season ?? 0, episode ?? 0, refreshNonce],
    staleTime: 60_000,
    gcTime: 90_000,
    retry: (failureCount, error) => !isUnauthorizedAuthError(error) && failureCount < 1,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () => {
      const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
      try {
        const res = await fetchStream({
          data: {
            detailPath,
            type: isTv ? "tv" : "movie",
            ...(isTv ? { season, episode } : {}),
            forceRefresh: refreshNonce > 0,
          },
        });
        if (res.ok && res.url.startsWith("https://")) {
          preconnectMediaOrigin(res.url);
        }
        const elapsed = Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0));
        setClientStreamFetchMs(res.ok && typeof res.resolveMs === "number" ? Math.max(elapsed, res.resolveMs) : elapsed);
        if (!res.ok && (res.reason === "provider-error" || res.reason === "rate-limited")) {
          reportPlaybackMetric({
            kind: "stream-fail",
            provider: "axis",
            format: "mp4",
            streamFetchMs: elapsed,
            errorCode: res.reason,
          });
        }
        return res;
      } catch (err) {
        if (!isUnauthorizedAuthError(err)) {
          reportPlaybackMetric({
            kind: "stream-fail",
            provider: "axis",
            format: "mp4",
            streamFetchMs: Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0)),
            errorCode: "axis_stream_error",
          });
        }
        throw err;
      }
    },
  });

  // 2. Load captions in parallel AFTER the stream call returns — never blocks playback
  const captionsQuery = useQuery({
    queryKey: ["axis-captions", detailPath, season ?? 0, episode ?? 0],
    enabled: Boolean(streamQuery.data?.ok),
    staleTime: 1000 * 60 * 30,
    refetchOnWindowFocus: false,
    queryFn: () =>
      fetchCaptions({
        data: {
          detailPath,
          ...(isTv ? { season, episode } : {}),
        },
      }),
  });

  // Guide: if captions returned 404 ("No playable video id found"), wait 2–3 minutes and retry once
  const captionsRetryAfterMs = captionsQuery.data?.retryAfterMs;
  const refetchCaptions = captionsQuery.refetch;
  useEffect(() => {
    if (!captionsRetryAfterMs || captionsRetriedRef.current) return;
    captionsRetriedRef.current = true;
    const t = window.setTimeout(() => {
      void refetchCaptions();
    }, captionsRetryAfterMs);
    return () => window.clearTimeout(t);
  }, [captionsRetryAfterMs, refetchCaptions]);

  const isAuthErr = isUnauthorizedAuthError(streamQuery.error);

  useEffect(() => {
    if (!isAuthErr || authRedirectedRef.current) return;
    authRedirectedRef.current = true;
    const qs = new URLSearchParams();
    if (isTv) {
      qs.set("type", "tv");
      qs.set("season", String(season ?? 1));
      qs.set("episode", String(episode ?? 1));
    }
    const destination = `/watch/title/${encodeURIComponent(detailPath)}${qs.toString() ? `?${qs.toString()}` : ""}`;
    savePendingAuthIntent({ redirect: destination, title: search.title });
    void supabase.auth.signOut({ scope: "local" }).catch(() => null);
    void navigate({
      to: "/auth",
      search: buildAuthRedirectSearch({ redirect: destination, title: search.title }),
      replace: true,
    });
  }, [isAuthErr, detailPath, isTv, season, episode, search.title, navigate]);

  const handleSourceExpired = useCallback(() => {
    if (autoRefreshCountRef.current >= 2) return false;
    autoRefreshCountRef.current += 1;
    setRefreshNonce((n) => n + 1);
    return true;
  }, []);

  const subtitleTracks = useMemo(
    () =>
      (captionsQuery.data?.captions ?? []).map((c) => ({
        id: c.id,
        label: c.lanName,
        srclang: c.lan,
        src: c.vttUrl,
        default: c.isDefault,
      })),
    [captionsQuery.data],
  );

  const telemetryContext = useMemo(
    () => ({
      provider: "axis" as const,
      mediaType: "axis" as const,
      streamFetchMs:
        clientStreamFetchMs ?? (streamQuery.data?.ok ? streamQuery.data.resolveMs : undefined),
      clickStartedAt: clickStartedAtRef.current,
    }),
    [clientStreamFetchMs, streamQuery.data],
  );

  const s = streamQuery.data;
  const axisDetails = detailsQuery.data?.ok ? detailsQuery.data.details : null;
  const displayTitle = search.title || (s?.ok ? s.title : "") || axisDetails?.title || detailPath;
  const coverPoster = axisDetails?.cover || undefined;

  // Support moving to both next episode in current season AND Episode 1 of the next season!
  const nextEpisodePlan = useMemo(() => {
    if (!isTv || season == null || episode == null) return null;
    const axisSeasons = detailsQuery.data?.ok ? detailsQuery.data.seasons?.seasons ?? [] : [];
    const currentSeasonObj = axisSeasons.find((x) => x.season === season);
    const currentMaxEp = currentSeasonObj?.maxEp ?? search.maxEp;
    if (currentMaxEp != null && episode < currentMaxEp) {
      const nextEpNum = episode + 1;
      const href = `/watch/title/${encodeURIComponent(detailPath)}?type=tv&season=${season}&episode=${nextEpNum}&maxEp=${currentMaxEp}&back=${encodeURIComponent(backDetailPath)}&title=${encodeURIComponent(displayTitle)}`;
      return {
        seasonNumber: season,
        episodeNumber: nextEpNum,
        label: `Season ${season} · Episode ${nextEpNum}`,
        href,
      };
    }
    const sortedSeasons = [...axisSeasons].sort((a, b) => a.season - b.season);
    const nextSeasonObj = sortedSeasons.find((x) => x.season > season && x.maxEp > 0);
    if (nextSeasonObj) {
      const href = `/watch/title/${encodeURIComponent(detailPath)}?type=tv&season=${nextSeasonObj.season}&episode=1&maxEp=${nextSeasonObj.maxEp}&back=${encodeURIComponent(backDetailPath)}&title=${encodeURIComponent(displayTitle)}`;
      return {
        seasonNumber: nextSeasonObj.season,
        episodeNumber: 1,
        label: `Season ${nextSeasonObj.season} · Episode 1`,
        href,
      };
    }
    return null;
  }, [isTv, season, episode, detailsQuery.data, search.maxEp, detailPath, backDetailPath, displayTitle]);

  const watchHistoryMeta = useMemo<WatchHistorySessionMeta>(
    () => ({
      itemKey,
      mediaType: isTv ? "episode" : "movie",
      catalog: "non_translated",
      detailPath: backDetailPath,
      seriesKey: isTv ? `axis_series:${backDetailPath}` : null,
      seriesTitle: isTv ? displayTitle : null,
      title: displayTitle,
      episodeTitle: isTv && episode ? `Episode ${episode}` : null,
      posterUrl: coverPoster ?? null,
      thumbnailUrl: coverPoster ?? null,
      watchUrl,
      detailUrl: `/title/${encodeURIComponent(backDetailPath)}`,
      seasonNumber: isTv ? (season ?? 1) : null,
      episodeNumber: isTv ? (episode ?? 1) : null,
      nextEpisode: nextEpisodePlan
        ? {
            watchUrl: nextEpisodePlan.href,
            title: `Episode ${nextEpisodePlan.episodeNumber}`,
            seasonNumber: nextEpisodePlan.seasonNumber,
            episodeNumber: nextEpisodePlan.episodeNumber,
            thumbnailUrl: coverPoster ?? null,
          }
        : null,
    }),
    [itemKey, isTv, backDetailPath, displayTitle, episode, coverPoster, watchUrl, season, nextEpisodePlan],
  );

  const previewConfig = useMemo(
    () =>
      s?.ok && s.previewRemaining !== null
        ? {
            remaining: s.previewRemaining,
            beat: (action: "start" | "tick" | "pause") => beat({ data: { action } }),
          }
        : undefined,
    [s, beat],
  );

  const directDownload = useMemo(() => {
    if (!s?.ok || !s.isPremium) return undefined;
    const bestQuality = s.qualities.find((q) => Boolean(q.downloadUrl));
    if (!bestQuality?.downloadUrl) return undefined;
    return {
      url: bestQuality.downloadUrl,
      filename: buildDownloadFilename(displayTitle, s.type, season, episode, bestQuality.resolution),
    };
  }, [s, displayTitle, season, episode]);

  useEffect(() => {
    if (!s?.ok) return;
    openPlayer({
      sessionId,
      src: s.url,
      qualitySources: s.qualities,
      maxAutoResolution: 720,
      subtitleTracks,
      title: displayTitle,
      subtitle: isTv ? `Season ${season} · Episode ${episode}` : "Original Audio",
      poster: coverPoster,
      startAt: initialResumeAt,
      onProgress: handleSaveProgress,
      backTo,
      watchUrl,
      directDownload,
      nextHref: nextEpisodePlan
        ? { label: nextEpisodePlan.label, href: nextEpisodePlan.href }
        : undefined,
      preview: previewConfig,
      onSourceExpired: handleSourceExpired,
      telemetryContext,
      watchHistoryMeta,
      forceStartFromBeginning,
    });
  }, [
    s,
    openPlayer,
    sessionId,
    subtitleTracks,
    displayTitle,
    isTv,
    season,
    episode,
    coverPoster,
    initialResumeAt,
    handleSaveProgress,
    backTo,
    watchUrl,
    directDownload,
    nextEpisodePlan,
    previewConfig,
    handleSourceExpired,
    telemetryContext,
    watchHistoryMeta,
    forceStartFromBeginning,
  ]);

  if (isSameActivePlayer) {
    return <div className="fixed inset-0 bg-black" aria-hidden="true" />;
  }

  if (isAuthErr) {
    return (
      <PlayerLoading
        title={search.title}
        backTo={backTo}
        stage="Session expired — redirecting to sign in…"
      />
    );
  }

  if (streamQuery.isLoading) {
    return (
      <PlayerLoading
        title={search.title}
        subtitle={isTv ? `Season ${season} · Episode ${episode}` : undefined}
        backTo={backTo}
        stage="Resolving HD video stream…"
      />
    );
  }

  if (streamQuery.error || !s) {
    return (
      <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center px-6 text-center">
        <p className="text-base font-medium text-foreground">Couldn&apos;t start playback.</p>
        <p className="mt-1.5 text-sm text-muted-foreground">
          Please check your connection and try again.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          <Button
            variant="hero"
            disabled={streamQuery.isFetching}
            onClick={() => setRefreshNonce((n) => n + 1)}
          >
            <RefreshCw className={`size-4 ${streamQuery.isFetching ? "animate-spin" : ""}`} />
            Try again
          </Button>
          <Button asChild variant="glass">
            <Link to="/title/$detailPath" params={{ detailPath: backDetailPath }}>
              Back to title
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  if (!s.ok && (s.reason === "preview-used" || s.reason === "promo-expired")) {
    return (
      <Paywall
        title={search.title || detailPath}
        backTo={backTo}
        variant={s.reason === "promo-expired" ? "promo-expired" : "preview-ended"}
      />
    );
  }

  if (!s.ok) {
    return (
      <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center px-6 text-center">
        <p className="text-base font-medium text-foreground">Playback unavailable</p>
        <p className="mt-1.5 text-sm text-muted-foreground">{s.message}</p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          <Button variant="hero" onClick={() => setRefreshNonce((n) => n + 1)}>
            <RefreshCw className="mr-1.5 size-4" /> Retry
          </Button>
          {s.reason === "not-available" && (
            <Button asChild variant="glass">
              <Link to="/choose-catalogue">Switch to Translated</Link>
            </Button>
          )}
          <Button asChild variant="glass">
            <Link to="/title/$detailPath" params={{ detailPath: backDetailPath }}>
              Back to title
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  return <div className="fixed inset-0 bg-black" aria-hidden="true" />;
}
