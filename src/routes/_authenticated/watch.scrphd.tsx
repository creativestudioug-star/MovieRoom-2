import { useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { ArrowLeft, ExternalLink, RefreshCw, Server } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { VideoPlayer } from "@/components/ms/VideoPlayer";
import { Paywall, PlayerLoading } from "@/components/ms/WatchGate";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { previewHeartbeat } from "@/lib/stream.functions";
import type { ScrpHdAuthorizedPlaybackResult } from "@/lib/scrphd.functions";
import { getOrCreateWebDeviceId } from "@/lib/web-device-id";

type WatchScrpHdSearch = {
  provider?: string | undefined;
  type?: "movie" | "tv" | undefined;
  tmdbId?: number | undefined;
  season?: number | undefined;
  episode?: number | undefined;
  id?: string | undefined;
  url?: string | undefined;
  extractor?: string | undefined;
  title?: string | undefined;
  poster?: string | undefined;
};

export const Route = createFileRoute("/_authenticated/watch/scrphd")({
  validateSearch: (raw: Record<string, unknown>): WatchScrpHdSearch => {
    const parseNum = (v: unknown) => {
      const n = Number(v);
      return Number.isInteger(n) && n > 0 ? n : undefined;
    };
    return {
      provider: typeof raw["provider"] === "string" ? raw["provider"].trim() : undefined,
      type: raw["type"] === "tv" ? "tv" : "movie",
      tmdbId: parseNum(raw["tmdbId"]),
      season: parseNum(raw["season"]),
      episode: parseNum(raw["episode"]),
      id: typeof raw["id"] === "string" ? raw["id"].trim() : undefined,
      url: typeof raw["url"] === "string" ? raw["url"].trim() : undefined,
      extractor: typeof raw["extractor"] === "string" ? raw["extractor"].trim() : undefined,
      title: typeof raw["title"] === "string" ? raw["title"].trim() : undefined,
      poster: typeof raw["poster"] === "string" ? raw["poster"].trim() : undefined,
    };
  },
  head: () => ({
    meta: [
      { title: "Watch Scrp HD — MovieStream" },
      { name: "robots", content: "noindex" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: WatchScrpHdPage,
});

function WatchScrpHdPage() {
  const search = Route.useSearch();
  const beatFn = useServerFn(previewHeartbeat);
  const [selectedSourceIdx, setSelectedSourceIdx] = useState(0);

  const hasValidTarget = Boolean(search.tmdbId || search.id || search.url);

  const playQuery = useQuery<ScrpHdAuthorizedPlaybackResult>({
    queryKey: [
      "scrphd-watch-play",
      search.provider ?? "castel",
      search.type ?? "movie",
      search.tmdbId ?? null,
      search.season ?? null,
      search.episode ?? null,
      search.id ?? null,
      search.url ?? null,
      search.extractor ?? null,
    ],
    enabled: hasValidTarget,
    staleTime: 60_000,
    retry: 0,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (!accessToken) {
        return {
          success: false,
          provider: "scrphd",
          code: "UNAUTHORIZED",
          error: "Please sign in to watch on Scrp HD.",
          status: 401,
        };
      }

      const deviceId = await getOrCreateWebDeviceId().catch(() => null);
      const res = await fetch("/api/scrphd/play", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          ...(deviceId ? { "X-Device-Id": deviceId } : {}),
        },
        body: JSON.stringify({
          provider: search.provider ?? (search.tmdbId ? "castel" : "netmirror"),
          type: search.type ?? "movie",
          tmdbId: search.tmdbId,
          season: search.season,
          episode: search.episode,
          id: search.id,
          url: search.url,
          extractor: search.extractor,
          title: search.title,
        }),
      });

      const json = (await res.json().catch(() => null)) as ScrpHdAuthorizedPlaybackResult | null;
      if (!json) {
        return {
          success: false,
          provider: "scrphd",
          code: "UPSTREAM_ERROR",
          error: `Scrp HD returned an unexpected response (HTTP ${res.status}).`,
          status: res.status || 502,
        };
      }
      return json;
    },
  });

  const data = playQuery.data;

  const previewConfig = useMemo(() => {
    if (!data?.success || data.isPremium || data.previewRemaining === null) return undefined;
    return {
      remaining: data.previewRemaining,
      beat: (action: "start" | "tick" | "pause") => beatFn({ data: { action } }),
    };
  }, [beatFn, data]);

  if (!hasValidTarget) {
    return (
      <div className="flex min-h-[100dvh] flex-col items-center justify-center gap-4 bg-black p-6 text-center text-white">
        <p className="text-base font-medium">Select a title from Scrp HD to start watching.</p>
        <Button asChild>
          <Link to="/scrphd">Browse Scrp HD</Link>
        </Button>
      </div>
    );
  }

  if (playQuery.isLoading) {
    return (
      <PlayerLoading
        title={search.title ?? "Scrp HD"}
        subtitle="Scrp HD"
        backdrop={search.poster}
        backTo="/scrphd"
      />
    );
  }

  if (!data || !data.success) {
    if (data && (data.code === "PREVIEW_USED" || data.code === "PROMO_EXPIRED")) {
      return (
        <Paywall
          title={search.title ?? "Scrp HD"}
          {...(search.poster ? { backdrop: search.poster } : {})}
          backTo="/scrphd"
          variant={data.code === "PROMO_EXPIRED" ? "promo-expired" : "preview-ended"}
        />
      );
    }

    return (
      <div className="flex min-h-[100dvh] flex-col items-center justify-center gap-4 bg-black p-6 text-center text-white">
        <p className="max-w-md text-sm text-white/90 sm:text-base">
          {data?.error ?? "Unable to load stream from Scrp HD right now."}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Button type="button" onClick={() => void playQuery.refetch()} className="gap-2">
            <RefreshCw className="size-4" />
            Retry
          </Button>
          <Button asChild variant="outline">
            <Link to="/scrphd" className="gap-2">
              <ArrowLeft className="size-4" />
              Back to Scrp HD
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  const playableSources = data.sources;
  const activeSource = playableSources[selectedSourceIdx] ?? playableSources[0];
  const fallbackUrls = playableSources
    .filter((_, i) => i !== selectedSourceIdx)
    .map((s) => s.url);

  if (!activeSource) {
    return (
      <div className="flex min-h-[100dvh] flex-col items-center justify-center gap-4 bg-black p-6 text-center text-white">
        <p className="text-sm text-white/80">No stream URL was returned for this item.</p>
        <Button asChild variant="outline">
          <Link to="/scrphd">Back to Scrp HD</Link>
        </Button>
      </div>
    );
  }

  const serverSelector =
    playableSources.length > 1 ? (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/20 bg-white/10 px-3 text-xs font-semibold text-white backdrop-blur-sm transition hover:bg-white/20"
          >
            <Server className="size-3.5" />
            <span className="max-w-[140px] truncate">{activeSource.label}</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-h-72 w-64 overflow-y-auto">
          <DropdownMenuLabel>Scrp HD Servers</DropdownMenuLabel>
          {playableSources.map((src, idx) => (
            <DropdownMenuItem
              key={`${src.url}-${idx}`}
              onClick={() => setSelectedSourceIdx(idx)}
              className="flex items-center justify-between gap-2"
            >
              <span className="truncate">{src.label}</span>
              <span className="shrink-0 text-[10px] text-muted-foreground uppercase">
                {src.format}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    ) : (
      <a
        href={activeSource.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/20 bg-white/10 px-3 text-xs font-semibold text-white backdrop-blur-sm transition hover:bg-white/20"
      >
        <ExternalLink className="size-3.5" />
        <span className="hidden sm:inline">Direct Link</span>
      </a>
    );

  return (
    <VideoPlayer
      key={`scrphd-${activeSource.url}`}
      src={activeSource.url}
      fallbackUrls={fallbackUrls}
      title={search.title ?? data.title ?? "Scrp HD"}
      subtitle={`Scrp HD · ${activeSource.label}`}
      poster={search.poster}
      subtitleTracks={data.subtitles.map((s, idx) => ({
        id: `scrphd-sub-${idx}`,
        label: s.label,
        srclang: s.lang || "en",
        src: s.url,
        default: idx === 0,
      }))}
      backTo="/scrphd"
      preview={previewConfig}
      headerActions={serverSelector}
    />
  );
}
