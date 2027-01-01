import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  Calendar,
  Film,
  Flame,
  Loader2,
  Lock,
  Play,
  Radio,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { BackButton } from "@/components/ms/BackButton";
import { VideoPlayer } from "@/components/ms/VideoPlayer";
import { Paywall } from "@/components/ms/WatchGate";
import { useAuth } from "@/hooks/use-auth";
import { previewHeartbeat } from "@/lib/stream.functions";
import {
  fetchAxisSportsEventPublicFn,
  getAxisSportsLivePlaybackFn,
  type AxisSportsClip,
} from "@/lib/yocinema-axis.functions";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/sports/$matchId")({
  head: () => ({
    meta: [{ title: "Match Center — MovieStream Sports" }],
  }),
  component: SportsMatchPage,
});

function formatKickoff(iso: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatDurationSec(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function SportsMatchPage() {
  const { matchId } = Route.useParams();
  const { user } = useAuth();
  const fetchPublicEvent = useServerFn(fetchAxisSportsEventPublicFn);
  const fetchLivePlayback = useServerFn(getAxisSportsLivePlaybackFn);
  const beat = useServerFn(previewHeartbeat);

  const [watchingLive, setWatchingLive] = useState(false);
  const [activeClip, setActiveClip] = useState<AxisSportsClip | null>(null);
  const [liveRefreshNonce, setLiveRefreshNonce] = useState(0);

  const publicEventQuery = useQuery({
    queryKey: ["axis-sports-event-public", matchId],
    staleTime: 45_000,
    refetchOnWindowFocus: false,
    queryFn: () => fetchPublicEvent({ data: { matchId } }),
  });

  const livePlaybackQuery = useQuery({
    queryKey: ["axis-sports-live", matchId, liveRefreshNonce],
    enabled: Boolean(user && watchingLive),
    staleTime: 0,
    refetchOnWindowFocus: false,
    queryFn: () =>
      fetchLivePlayback({
        data: { matchId, forceRefresh: liveRefreshNonce > 0 },
      }),
  });

  const publicMatch = publicEventQuery.data?.ok ? publicEventQuery.data.match : null;
  const liveRes = livePlaybackQuery.data;
  const match = liveRes?.ok ? liveRes.match : publicMatch;

  // Per official app: while a match is live and playing, re-fetch /api/sports/events/:id every 30s
  // to keep the 5-minute liveStream.url fresh.
  const matchStatus = match?.status;
  useEffect(() => {
    if (!watchingLive || !user) return;
    if (matchStatus && matchStatus !== "live") return;
    const timer = window.setInterval(() => {
      setLiveRefreshNonce((n) => n + 1);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [watchingLive, user, matchStatus]);

  // Fullscreen player mode when watching a Replay / Highlight clip
  if (activeClip) {
    const matchTitle = match
      ? `${match.teams.home.name} vs ${match.teams.away.name}`
      : activeClip.title;
    return (
      <VideoPlayer
        src={activeClip.url}
        title={activeClip.title || matchTitle}
        subtitle={match ? `${match.league} · ${matchTitle}` : undefined}
        poster={activeClip.cover}
        backTo={`/sports/${encodeURIComponent(matchId)}`}
        onBack={() => setActiveClip(null)}
        telemetryContext={{ provider: "live", mediaType: "live" }}
      />
    );
  }

  // Fullscreen Live Stream player mode
  if (watchingLive && user) {
    if (liveRes && !liveRes.ok && (liveRes.reason === "preview-used" || liveRes.reason === "promo-expired")) {
      return (
        <Paywall
          title={
            match
              ? `${match.teams.home.name} vs ${match.teams.away.name}`
              : "Live Sports Stream"
          }
          backTo={`/sports/${encodeURIComponent(matchId)}`}
          onMaybeLater={() => setWatchingLive(false)}
          variant={liveRes.reason === "promo-expired" ? "promo-expired" : "preview-ended"}
        />
      );
    }

    if (liveRes?.ok && liveRes.liveUrl) {
      const liveTitle = `${liveRes.match.teams.home.name} ${liveRes.match.teams.home.score ?? 0} - ${liveRes.match.teams.away.score ?? 0} ${liveRes.match.teams.away.name}`;
      const previewConfig =
        liveRes.previewRemaining === null
          ? undefined
          : {
              remaining: liveRes.previewRemaining,
              beat: (action: "start" | "tick" | "pause") => beat({ data: { action } }),
            };
      return (
        <VideoPlayer
          src={liveRes.liveUrl}
          title={liveTitle}
          subtitle={`${liveRes.match.league}${liveRes.match.timeDesc ? ` · ${liveRes.match.timeDesc}` : ""}`}
          isLive
          backTo={`/sports/${encodeURIComponent(matchId)}`}
          onBack={() => setWatchingLive(false)}
          preview={previewConfig}
          onSourceExpired={() => setLiveRefreshNonce((n) => n + 1)}
          telemetryContext={{ provider: "live", mediaType: "live" }}
        />
      );
    }
  }

  if (publicEventQuery.isLoading && !match) {
    return (
      <div className="flex min-h-[70vh] flex-col items-center justify-center gap-3 pt-20">
        <Loader2 className="size-8 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Loading match details…</p>
      </div>
    );
  }

  if (!match) {
    return (
      <div className="mx-auto flex min-h-[65vh] max-w-md flex-col items-center justify-center gap-4 px-6 pt-24 text-center">
        <h1 className="font-display text-3xl text-foreground">Match not found</h1>
        <p className="text-sm text-muted-foreground">
          {publicEventQuery.data && !publicEventQuery.data.ok
            ? publicEventQuery.data.error
            : "This match could not be loaded right now."}
        </p>
        <div className="flex flex-wrap gap-3">
          <Button variant="hero" onClick={() => void publicEventQuery.refetch()}>
            <RefreshCw className="mr-1.5 size-4" /> Retry
          </Button>
          <Button asChild variant="glass">
            <Link to="/sports">Back to Sports</Link>
          </Button>
        </div>
      </div>
    );
  }

  const isLive = match.status === "live";

  return (
    <div className="mx-auto max-w-5xl px-4 pb-16 pt-24 md:px-8">
      <div className="mb-5">
        <BackButton fallbackTo="/sports" />
      </div>

      {/* Match Scoreboard Card */}
      <section className="rounded-2xl border border-border bg-surface/85 p-6 shadow-card sm:p-8">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-semibold uppercase tracking-wide text-foreground">
            {match.league}
            {match.round ? ` · ${match.round}` : ""}
            {match.season ? ` · ${match.season}` : ""}
          </span>
          {isLive ? (
            <span className="inline-flex items-center gap-1.5 rounded bg-red-600 px-2.5 py-1 text-xs font-bold uppercase tracking-wider text-white">
              <span className="size-2 animate-pulse rounded-full bg-white" />
              {match.timeDesc || "LIVE"}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <Calendar className="size-3.5" />
              {match.status === "finished" ? "Full Time" : formatKickoff(match.startTime)}
            </span>
          )}
        </div>

        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-4 text-center sm:gap-8">
          <div className="flex flex-col items-center gap-2">
            {match.teams.home.logo ? (
              <img
                src={match.teams.home.logo}
                alt={match.teams.home.name}
                referrerPolicy="no-referrer"
                className="size-14 rounded-full bg-background/60 object-contain p-1.5 sm:size-16"
              />
            ) : (
              <div className="flex size-14 items-center justify-center rounded-full bg-muted text-sm font-bold text-muted-foreground sm:size-16">
                {(match.teams.home.abbreviation || match.teams.home.name).slice(0, 3)}
              </div>
            )}
            <p className="text-sm font-semibold text-foreground sm:text-base">
              {match.teams.home.name}
            </p>
          </div>

          <div className="font-display text-4xl tracking-wider tabular-nums text-foreground sm:text-5xl">
            {match.teams.home.score !== null && match.teams.away.score !== null
              ? `${match.teams.home.score} - ${match.teams.away.score}`
              : "VS"}
          </div>

          <div className="flex flex-col items-center gap-2">
            {match.teams.away.logo ? (
              <img
                src={match.teams.away.logo}
                alt={match.teams.away.name}
                referrerPolicy="no-referrer"
                className="size-14 rounded-full bg-background/60 object-contain p-1.5 sm:size-16"
              />
            ) : (
              <div className="flex size-14 items-center justify-center rounded-full bg-muted text-sm font-bold text-muted-foreground sm:size-16">
                {(match.teams.away.abbreviation || match.teams.away.name).slice(0, 3)}
              </div>
            )}
            <p className="text-sm font-semibold text-foreground sm:text-base">
              {match.teams.away.name}
            </p>
          </div>
        </div>

        {/* Live Stream CTA */}
        {isLive && (
          <div className="mt-8 flex flex-col items-center gap-3 border-t border-border/70 pt-6">
            {!user ? (
              <Button asChild variant="hero" size="lg">
                <Link to="/auth" search={{ redirect: `/sports/${encodeURIComponent(matchId)}` }}>
                  <Lock className="mr-2 size-4" /> Sign in to Watch Live
                </Link>
              </Button>
            ) : match.liveStream.available ? (
              <>
                <Button
                  variant="hero"
                  size="lg"
                  disabled={livePlaybackQuery.isFetching}
                  onClick={() => {
                    setWatchingLive(true);
                    setLiveRefreshNonce((n) => n + 1);
                  }}
                >
                  {livePlaybackQuery.isFetching ? (
                    <>
                      <Loader2 className="mr-2 size-4 animate-spin" /> Connecting Live Feed…
                    </>
                  ) : (
                    <>
                      <Radio className="mr-2 size-4" /> Watch Live Stream
                    </>
                  )}
                </Button>
                {watchingLive && liveRes?.ok && !liveRes.liveUrl && (
                  <p className="text-center text-xs text-muted-foreground">
                    Live streaming is not enabled for this match or API key right now.
                  </p>
                )}
                {watchingLive && liveRes && !liveRes.ok && (
                  <p className="text-center text-xs text-destructive">{liveRes.message}</p>
                )}
              </>
            ) : (
              <p className="text-xs text-muted-foreground">
                Live video feed is not available for this match yet.
              </p>
            )}
          </div>
        )}
      </section>

      {/* Full Replays (only rendered when non-empty) */}
      {match.replay.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-3 flex items-center gap-2 font-display text-2xl tracking-wide text-foreground">
            <Film className="size-5 text-primary" /> Full Replays
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {match.replay.map((clip) => (
              <button
                key={clip.id}
                type="button"
                onClick={() => setActiveClip(clip)}
                className="group overflow-hidden rounded-xl border border-border bg-surface text-left transition-colors hover:border-primary/60"
              >
                <div className="relative aspect-video w-full bg-muted">
                  {clip.cover && (
                    <img
                      src={clip.cover}
                      alt={clip.title}
                      referrerPolicy="no-referrer"
                      className="size-full object-cover transition-transform duration-300 group-hover:scale-105"
                    />
                  )}
                  <div className="absolute inset-0 flex items-center justify-center bg-black/35">
                    <span className="flex size-11 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-glow">
                      <Play className="ml-0.5 size-5 fill-current" />
                    </span>
                  </div>
                  {clip.durationSeconds ? (
                    <span className="absolute bottom-2 right-2 rounded bg-black/80 px-1.5 py-0.5 text-xs tabular-nums text-white">
                      {formatDurationSec(clip.durationSeconds)}
                    </span>
                  ) : null}
                </div>
                <div className="p-3">
                  <p className="truncate text-sm font-semibold text-foreground">{clip.title}</p>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Highlights (only rendered when non-empty) */}
      {match.highlights.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-3 flex items-center gap-2 font-display text-2xl tracking-wide text-foreground">
            <Flame className="size-5 text-primary" /> Highlights
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {match.highlights.map((clip) => (
              <button
                key={clip.id}
                type="button"
                onClick={() => setActiveClip(clip)}
                className="group overflow-hidden rounded-xl border border-border bg-surface text-left transition-colors hover:border-primary/60"
              >
                <div className="relative aspect-video w-full bg-muted">
                  {clip.cover && (
                    <img
                      src={clip.cover}
                      alt={clip.title}
                      referrerPolicy="no-referrer"
                      className="size-full object-cover transition-transform duration-300 group-hover:scale-105"
                    />
                  )}
                  <div className="absolute inset-0 flex items-center justify-center bg-black/35">
                    <span className="flex size-11 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-glow">
                      <Play className="ml-0.5 size-5 fill-current" />
                    </span>
                  </div>
                  {clip.durationSeconds ? (
                    <span className="absolute bottom-2 right-2 rounded bg-black/80 px-1.5 py-0.5 text-xs tabular-nums text-white">
                      {formatDurationSec(clip.durationSeconds)}
                    </span>
                  ) : null}
                </div>
                <div className="p-3">
                  <p className="truncate text-sm font-semibold text-foreground">{clip.title}</p>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
