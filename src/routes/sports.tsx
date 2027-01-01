import { createFileRoute, Link, Outlet, useMatchRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  Calendar,
  Film,
  Flame,
  Loader2,
  Play,
  Radio,
  RefreshCw,
  Trophy,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ms/PageHeader";
import {
  fetchAxisSportsFeedFn,
  type AxisSportsMatch,
} from "@/lib/yocinema-axis.functions";
import { cn } from "@/lib/utils";

type SportsTab = "live" | "fixtures" | "replays" | "highlights";

export const Route = createFileRoute("/sports")({
  head: () => ({
    meta: [
      { title: "Live Sports, Fixtures & Replays — MovieStream" },
      {
        name: "description",
        content:
          "Watch live football & sports matches, check upcoming fixtures, and stream match replays and highlights.",
      },
    ],
  }),
  component: SportsLayout,
});

function SportsLayout() {
  const match = useMatchRoute();
  if (match({ to: "/sports/$matchId", fuzzy: true })) return <Outlet />;
  return <SportsHubPage />;
}

function formatMatchKickoff(iso: string): string {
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

function formatClipDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function TeamBadge({
  name,
  logo,
  abbr,
}: {
  name: string;
  logo?: string | undefined;
  abbr?: string | undefined;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      {logo ? (
        <img
          src={logo}
          alt={name}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="size-7 shrink-0 rounded-full bg-background/60 object-contain p-0.5"
        />
      ) : (
        <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-bold text-muted-foreground uppercase">
          {(abbr || name).slice(0, 3)}
        </div>
      )}
      <span className="truncate text-sm font-medium text-foreground">{name}</span>
    </div>
  );
}

function MatchCard({
  match,
  flashed = false,
  clipMode,
}: {
  match: AxisSportsMatch;
  flashed?: boolean | undefined;
  clipMode?: "replay" | "highlight" | undefined;
}) {
  const isLive = match.status === "live";
  const featuredClip =
    clipMode === "replay"
      ? match.replay[0]
      : clipMode === "highlight"
        ? match.highlights[0]
        : null;

  return (
    <Link
      to="/sports/$matchId"
      params={{ matchId: match.id }}
      className={cn(
        "group flex flex-col justify-between overflow-hidden rounded-xl border bg-surface/80 p-4 transition-all hover:border-primary/60 hover:bg-surface",
        flashed
          ? "border-primary ring-2 ring-primary/40"
          : isLive
            ? "border-red-500/40"
            : "border-border/80",
      )}
    >
      <div>
        <div className="mb-3 flex items-center justify-between gap-2 text-xs">
          <span className="truncate font-medium text-muted-foreground">
            {match.league}
            {match.round ? ` · ${match.round}` : ""}
          </span>
          {isLive ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-red-600/90 px-2 py-0.5 text-[10px] font-bold tracking-wider text-white uppercase">
              <span className="size-1.5 animate-pulse rounded-full bg-white" />
              {match.timeDesc || "LIVE"}
            </span>
          ) : (
            <span className="shrink-0 text-[11px] text-muted-foreground">
              {match.status === "finished" ? "FT" : formatMatchKickoff(match.startTime)}
            </span>
          )}
        </div>

        {featuredClip?.cover && (
          <div className="relative mb-3 aspect-video w-full overflow-hidden rounded-lg bg-muted">
            <img
              src={featuredClip.cover}
              alt={featuredClip.title}
              loading="lazy"
              referrerPolicy="no-referrer"
              className="size-full object-cover transition-transform duration-300 group-hover:scale-105"
            />
            <div className="absolute inset-0 flex items-center justify-center bg-black/35">
              <span className="flex size-10 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-glow">
                <Play className="ml-0.5 size-4 fill-current" />
              </span>
            </div>
            {featuredClip.durationSeconds ? (
              <span className="absolute bottom-2 right-2 rounded bg-black/80 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-white">
                {formatClipDuration(featuredClip.durationSeconds)}
              </span>
            ) : null}
          </div>
        )}

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <TeamBadge
              name={match.teams.home.name}
              logo={match.teams.home.logo}
              abbr={match.teams.home.abbreviation}
            />
            <span className="shrink-0 text-base font-bold tabular-nums text-foreground">
              {match.teams.home.score !== null ? match.teams.home.score : "-"}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <TeamBadge
              name={match.teams.away.name}
              logo={match.teams.away.logo}
              abbr={match.teams.away.abbreviation}
            />
            <span className="shrink-0 text-base font-bold tabular-nums text-foreground">
              {match.teams.away.score !== null ? match.teams.away.score : "-"}
            </span>
          </div>
        </div>
      </div>

      <div className="mt-4 flex items-center justify-between border-t border-border/60 pt-3 text-xs">
        {isLive && match.liveStream.available ? (
          <span className="inline-flex items-center gap-1.5 font-semibold text-primary">
            <Radio className="size-3.5" /> Watch Live Stream
          </span>
        ) : match.replay.length > 0 ? (
          <span className="inline-flex items-center gap-1.5 font-medium text-primary">
            <Play className="size-3.5 fill-current" /> {match.replay.length} Full Replay
            {match.replay.length > 1 ? "s" : ""}
          </span>
        ) : match.highlights.length > 0 ? (
          <span className="inline-flex items-center gap-1.5 font-medium text-primary">
            <Flame className="size-3.5" /> {match.highlights.length} Highlight
            {match.highlights.length > 1 ? "s" : ""}
          </span>
        ) : (
          <span className="text-muted-foreground">Match details</span>
        )}
        <span className="text-muted-foreground transition-colors group-hover:text-foreground">
          Open →
        </span>
      </div>
    </Link>
  );
}

function SportsHubPage() {
  const fetchFeed = useServerFn(fetchAxisSportsFeedFn);
  const [leagueId, setLeagueId] = useState<string>("");
  const [tab, setTab] = useState<SportsTab>("live");
  const [isVisible, setIsVisible] = useState(true);
  const [flashedIds, setFlashedIds] = useState<Set<string>>(new Set());
  const prevScoresRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setIsVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const feedQuery = useQuery({
    queryKey: ["axis-sports-feed", leagueId],
    staleTime: 20_000,
    refetchOnWindowFocus: false,
    // Keep showing last good data if a background poll fails
    placeholderData: (prev) => prev,
    queryFn: () => fetchFeed({ data: { leagueId: leagueId || undefined, days: 3 } }),
  });

  const lastGoodFeedRef = useRef<Extract<typeof feedQuery.data, { ok: true }> | null>(null);
  if (feedQuery.data?.ok) {
    lastGoodFeedRef.current = feedQuery.data;
  }
  const data = feedQuery.data?.ok ? feedQuery.data : lastGoodFeedRef.current;
  const refetchFeed = feedQuery.refetch;
  const liveMatches = useMemo(() => data?.live ?? [], [data?.live]);
  const fixtures = data?.fixtures ?? [];
  const replays = data?.replays ?? [];
  const highlights = data?.highlights ?? [];
  const leagues = data?.leagues ?? [];

  // Auto-select Fixtures or Replays if nothing is live on first load
  const autoSwitchedRef = useRef(false);
  useEffect(() => {
    if (autoSwitchedRef.current || !data) return;
    autoSwitchedRef.current = true;
    if (data.live.length === 0) {
      if (data.fixtures.length > 0) setTab("fixtures");
      else if (data.replays.length > 0) setTab("replays");
      else if (data.highlights.length > 0) setTab("highlights");
    }
  }, [data]);

  // Official app polling rule: only while at least one match is live AND screen is visible, poll every 30s
  useEffect(() => {
    if (!isVisible || liveMatches.length === 0) return;
    const timer = window.setInterval(() => {
      void refetchFeed();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [isVisible, liveMatches.length, refetchFeed]);

  // Flash match cards whenever a live score changes
  useEffect(() => {
    if (liveMatches.length === 0) return;
    const changed = new Set<string>();
    for (const m of liveMatches) {
      const sig = `${m.teams.home.score ?? ""}-${m.teams.away.score ?? ""}`;
      const prev = prevScoresRef.current.get(m.id);
      if (prev !== undefined && prev !== sig) {
        changed.add(m.id);
      }
      prevScoresRef.current.set(m.id, sig);
    }
    if (changed.size > 0) {
      setFlashedIds(changed);
      const t = window.setTimeout(() => setFlashedIds(new Set()), 2500);
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [liveMatches]);

  const activeList =
    tab === "live"
      ? liveMatches
      : tab === "fixtures"
        ? fixtures
        : tab === "replays"
          ? replays
          : highlights;

  return (
    <div className="pb-16">
      <PageHeader
        title="Live Sports"
        subtitle="Live matches, upcoming fixtures, full replays, and match highlights."
      />

      <div className="mx-auto max-w-[1600px] px-4 md:px-8">
        {/* League Filter Chips */}
        {leagues.length > 0 && (
          <div className="mb-5 flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
            <button
              type="button"
              onClick={() => setLeagueId("")}
              className={cn(
                "shrink-0 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors sm:text-sm",
                leagueId === ""
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-surface text-muted-foreground hover:text-foreground",
              )}
            >
              All Leagues
            </button>
            {leagues.map((l) => (
              <button
                key={l.id}
                type="button"
                onClick={() => setLeagueId(l.id)}
                className={cn(
                  "shrink-0 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors sm:text-sm",
                  leagueId === l.id
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-surface text-muted-foreground hover:border-primary/50 hover:text-foreground",
                )}
              >
                {l.name}
              </button>
            ))}
          </div>
        )}

        {/* Section Tabs + Refresh */}
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { id: "live", label: "Live Now", count: liveMatches.length, icon: Radio, show: true },
                { id: "fixtures", label: "Fixtures", count: fixtures.length, icon: Calendar, show: true },
                { id: "replays", label: "Replays", count: replays.length, icon: Film, show: !data || replays.length > 0 },
                { id: "highlights", label: "Highlights", count: highlights.length, icon: Flame, show: !data || highlights.length > 0 },
              ] as const
            )
              .filter((t) => t.show)
              .map((t) => {
                const Icon = t.icon;
                const active = tab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setTab(t.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-semibold transition-colors sm:text-sm",
                      active
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-surface text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3.5" />
                    {t.label}
                    <span className="rounded bg-black/20 px-1.5 py-0.5 text-[11px] tabular-nums">
                      {t.count}
                    </span>
                  </button>
                );
              })}
          </div>

          <Button
            variant="outline"
            size="sm"
            disabled={feedQuery.isFetching}
            onClick={() => void feedQuery.refetch()}
          >
            <RefreshCw className={cn("mr-1.5 size-3.5", feedQuery.isFetching && "animate-spin")} />
            Refresh
          </Button>
        </div>

        {feedQuery.isLoading && !data ? (
          <div className="flex min-h-[40vh] flex-col items-center justify-center gap-3">
            <Loader2 className="size-8 animate-spin text-primary" />
            <p className="text-sm text-muted-foreground">Loading live sports feed…</p>
          </div>
        ) : activeList.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-border bg-surface/60 px-6 py-16 text-center">
            <Trophy className="mb-3 size-10 text-muted-foreground/50" />
            <p className="text-sm font-medium text-foreground">
              {tab === "live"
                ? "No live matches right now."
                : tab === "fixtures"
                  ? "No upcoming fixtures found."
                  : tab === "replays"
                    ? "No recent full replays available."
                    : "No recent highlights available."}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Try switching tabs or selecting another league above.
            </p>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {activeList.map((match) => (
              <MatchCard
                key={match.id}
                match={match}
                flashed={flashedIds.has(match.id)}
                clipMode={tab === "replays" ? "replay" : tab === "highlights" ? "highlight" : undefined}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
