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
  getAxisCaptionsFn,
  getAxisPlaybackStreamFn,
} from "@/lib/yocinema-axis.functions";
import { AXIS_NON_TRANSLATED_ENABLED, HIDE_ALL_PUBLIC_CATALOG } from "@/lib/catalog";
import { VideoPlayer } from "@/components/ms/VideoPlayer";
import { Paywall, PlayerLoading } from "@/components/ms/WatchGate";
import { useMiniPlayer } from "@/hooks/use-mini-player";

type WatchTitleSearch = {
  type?: "movie" | "tv" | undefined;
  season?: number | undefined;
  episode?: number | undefined;
  maxEp?: number | undefined;
  back?: string | undefined;
  title?: string | undefined;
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
    return {
      type: s["type"] === "tv" ? "tv" : "movie",
      season: Number.isFinite(seasonNum) && seasonNum >= 1 ? Math.floor(seasonNum) : undefined,
      episode: Number.isFinite(episodeNum) && episodeNum >= 1 ? Math.floor(episodeNum) : undefined,
      maxEp: Number.isFinite(maxEpNum) && maxEpNum >= 1 ? Math.floor(maxEpNum) : undefined,
      back: typeof s["back"] === "string" && s["back"].trim() ? s["back"].trim() : undefined,
      title: typeof s["title"] === "string" && s["title"].trim() ? s["title"].trim() : undefined,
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
  const beat = useServerFn(previewHeartbeat);

  const authRedirectedRef = useRef(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const clickStartedAtRef = useRef<number | undefined>(undefined);
  const [clientStreamFetchMs, setClientStreamFetchMs] = useState<number | undefined>(undefined);

  const { consumeResumeHandoff } = useMiniPlayer();
  const isTv = search.type === "tv";
  const season = isTv ? search.season ?? 1 : undefined;
  const episode = isTv ? search.episode ?? 1 : undefined;
  const backDetailPath = search.back || detailPath;
  const backTo = `/title/${encodeURIComponent(backDetailPath)}`;
  const resumeKey = isTv ? `tv:${detailPath}:s${season}e${episode}` : `movie:${detailPath}`;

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

  const initialResumeAt = useMemo(
    () => consumeResumeHandoff(watchUrl) ?? getLocalResumePosition(resumeKey),
    [consumeResumeHandoff, watchUrl, resumeKey],
  );

  const handleSaveProgress = useCallback(
    (pos: number, dur: number) => {
      saveLocalResumePosition(resumeKey, pos, dur);
    },
    [resumeKey],
  );

  useEffect(() => {
    preconnectKnownAxisCdn();
    clickStartedAtRef.current = consumePlayClickStart();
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
  const captionsRetriedRef = useRef(false);
  useEffect(() => {
    const retryAfterMs = captionsQuery.data?.retryAfterMs;
    if (!retryAfterMs || captionsRetriedRef.current) return;
    captionsRetriedRef.current = true;
    const t = window.setTimeout(() => {
      void captionsQuery.refetch();
    }, retryAfterMs);
    return () => window.clearTimeout(t);
  }, [captionsQuery.data?.retryAfterMs, captionsQuery.refetch]);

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

  const autoRefreshCountRef = useRef(0);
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

  const s = streamQuery.data;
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
          <Button asChild variant="glass">
            <Link to="/title/$detailPath" params={{ detailPath: backDetailPath }}>
              Back to title
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  const displayTitle = search.title || s.title;
  const bestQuality = s.qualities[0];
  const directDownload =
    s.isPremium && bestQuality?.downloadUrl
      ? {
          url: bestQuality.downloadUrl,
          filename: buildDownloadFilename(
            displayTitle,
            s.type,
            season,
            episode,
            bestQuality.resolution,
          ),
        }
      : undefined;

  const previewConfig =
    s.previewRemaining === null
      ? undefined
      : {
          remaining: s.previewRemaining,
          beat: (action: "start" | "tick" | "pause") => beat({ data: { action } }),
        };

  const hasNextEpisode = isTv && episode != null && search.maxEp != null && episode < search.maxEp;
  const nextHref = hasNextEpisode
    ? {
        label: `Season ${season} · Episode ${episode! + 1}`,
        href: `/watch/title/${encodeURIComponent(detailPath)}?type=tv&season=${season}&episode=${episode! + 1}&maxEp=${search.maxEp}&back=${encodeURIComponent(backDetailPath)}&title=${encodeURIComponent(displayTitle)}`,
      }
    : undefined;

  return (
    <VideoPlayer
      key={resumeKey}
      src={s.url}
      qualitySources={s.qualities}
      maxAutoResolution={720}
      subtitleTracks={subtitleTracks}
      title={displayTitle}
      subtitle={isTv ? `Season ${season} · Episode ${episode}` : "Original Audio"}
      startAt={initialResumeAt}
      onProgress={handleSaveProgress}
      backTo={backTo}
      watchUrl={watchUrl}
      directDownload={directDownload}
      nextHref={nextHref}
      preview={previewConfig}
      onSourceExpired={handleSourceExpired}
      telemetryContext={telemetryContext}
    />
  );
}
