import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, Server } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { supabase } from "@/integrations/supabase/client";
import type {
  RiveStreamContentType,
  RiveStreamPlaybackMode,
  RiveStreamPublicConfig,
} from "@/lib/rivestream.functions";
import { cn } from "@/lib/utils";

export type PlaybackSourceId =
  | "primary"
  | "rivestream:standard"
  | "rivestream:aggregator"
  | "rivestream:torrent";

export type PlaybackSourceOption = {
  id: PlaybackSourceId;
  label: string;
  description: string;
  provider: string;
  mode?: RiveStreamPlaybackMode;
};

export type RiveStreamPlayApiResponse =
  | {
      success: true;
      provider: "rivestream";
      type: RiveStreamContentType;
      tmdbId: number;
      mode: RiveStreamPlaybackMode;
      embedUrl: string;
      season?: number;
      episode?: number;
      previewRemaining: number | null;
      isPremium: boolean;
      cached?: boolean;
    }
  | {
      success: false;
      provider: "rivestream";
      code: string;
      error: string;
      previewRemaining?: number;
    };

export function getPrimaryProviderLabel(
  provider?: "yocinema" | "munowatch" | "bunny" | "storage" | "direct" | "axis" | null,
): string {
  switch (provider) {
    case "bunny":
    case "axis":
      return "MovieStream HD";
    case "yocinema":
    case "munowatch":
    case "storage":
      return "MovieStream Cloud";
    default:
      return "MovieStream Player";
  }
}

export function extractRiveStreamMode(source: PlaybackSourceId): RiveStreamPlaybackMode | null {
  if (source === "rivestream:standard") return "standard";
  if (source === "rivestream:aggregator") return "aggregator";
  if (source === "rivestream:torrent") return "torrent";
  return null;
}

export function buildAvailablePlaybackSources(params: {
  primaryLabel: string;
  hasPrimarySource: boolean;
  contentType: RiveStreamContentType;
  tmdbId: number | null | undefined;
  riveConfig: RiveStreamPublicConfig | null | undefined;
}): PlaybackSourceOption[] {
  const options: PlaybackSourceOption[] = [];

  if (params.hasPrimarySource) {
    options.push({
      id: "primary",
      label: params.primaryLabel,
      description: "Default MovieStream player",
      provider: "primary",
    });
  }

  const validTmdbId =
    typeof params.tmdbId === "number" && Number.isInteger(params.tmdbId) && params.tmdbId > 0;
  const riveAvailable = Boolean(
    validTmdbId &&
      params.riveConfig?.enabled &&
      (params.contentType === "movie"
        ? params.riveConfig.movieEnabled
        : params.riveConfig.tvEnabled),
  );

  if (riveAvailable) {
    const modeItems: Array<{ mode: RiveStreamPlaybackMode; label: string; description: string }> = [
      {
        mode: "standard",
        label: "Server 1 (HD)",
        description: "Standard MovieStream server",
      },
      {
        mode: "aggregator",
        label: "Server 2 (Multi)",
        description: "Multi-source streaming server",
      },
      {
        mode: "torrent",
        label: "Server 3 (Alt)",
        description: "Alternative streaming server",
      },
    ];

    // Order the admin-configured default mode first among secondary server options
    const defaultMode = params.riveConfig?.defaultMode ?? "standard";
    modeItems.sort((a, b) => {
      if (a.mode === defaultMode) return -1;
      if (b.mode === defaultMode) return 1;
      return 0;
    });

    for (const item of modeItems) {
      options.push({
        id: `rivestream:${item.mode}`,
        label: item.label,
        description:
          item.mode === defaultMode ? `${item.description} · Default` : item.description,
        provider: "rivestream",
        mode: item.mode,
      });
    }
  }

  return options;
}

/**
 * Non-blocking query for RiveStream public provider config.
 * Cached for 60s so it never delays Bunny Stream or direct CDN playback startup.
 */
export function useRiveStreamConfig(options?: { enabled?: boolean }) {
  return useQuery<RiveStreamPublicConfig | null>({
    queryKey: ["rivestream-config"],
    enabled: options?.enabled ?? true,
    staleTime: 60_000,
    gcTime: 300_000,
    retry: 0,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      try {
        const res = await fetch("/api/rivestream/config", { method: "GET" });
        if (!res.ok) return null;
        const json = (await res.json()) as { success?: boolean } & RiveStreamPublicConfig;
        if (!json || json.success === false) return null;
        return {
          provider: "rivestream",
          enabled: Boolean(json.enabled),
          defaultMode: json.defaultMode ?? "standard",
          supportedContentTypes: Array.isArray(json.supportedContentTypes)
            ? json.supportedContentTypes
            : ["movie", "tv"],
          movieEnabled: Boolean(json.movieEnabled),
          tvEnabled: Boolean(json.tvEnabled),
          downloadsEnabled: Boolean(json.downloadsEnabled),
          allowedOrigin: json.allowedOrigin || "https://www.rivestream.app",
          modes: Array.isArray(json.modes) ? json.modes : ["standard", "aggregator", "torrent"],
        };
      } catch {
        return null;
      }
    },
  });
}

/**
 * Fetches an authorized RiveStream embed URL from `/api/rivestream/play` ONLY when
 * a RiveStream source is actively selected, caching by (type, tmdbId, mode, season, episode).
 */
export function useRiveStreamPlayback(params: {
  enabled: boolean;
  type: RiveStreamContentType;
  tmdbId: number | null | undefined;
  mode: RiveStreamPlaybackMode | null;
  season?: number | undefined;
  episode?: number | undefined;
  movieId?: string | undefined;
  seriesId?: string | undefined;
  episodeId?: string | undefined;
}) {
  const validTmdb =
    typeof params.tmdbId === "number" && Number.isInteger(params.tmdbId) && params.tmdbId > 0;
  const validTv =
    params.type === "movie" ||
    (typeof params.season === "number" &&
      params.season >= 1 &&
      typeof params.episode === "number" &&
      params.episode >= 1);

  const shouldFetch = Boolean(params.enabled && params.mode && validTmdb && validTv);

  return useQuery<RiveStreamPlayApiResponse>({
    queryKey: [
      "rivestream-play",
      params.type,
      params.tmdbId ?? 0,
      params.mode ?? "standard",
      params.type === "tv" ? params.season ?? 0 : 0,
      params.type === "tv" ? params.episode ?? 0 : 0,
    ],
    enabled: shouldFetch,
    staleTime: 1000 * 60 * 10, // Reuse resolved embed URL without unnecessary regeneration
    gcTime: 1000 * 60 * 20,
    retry: 0,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const { data: sessionData } = await supabase.auth.getSession();
      let accessToken = sessionData.session?.access_token;
      if (!accessToken) {
        const refreshed = await supabase.auth.refreshSession().catch(() => null);
        accessToken = refreshed?.data?.session?.access_token;
      }
      if (!accessToken) {
        return {
          success: false,
          provider: "rivestream",
          code: "UNAUTHORIZED",
          error: "Please sign in to play videos on MovieStream.",
        };
      }

      const qs = new URLSearchParams();
      qs.set("type", params.type);
      qs.set("tmdbId", String(params.tmdbId));
      qs.set("mode", params.mode ?? "standard");
      if (params.type === "tv" && params.season && params.episode) {
        qs.set("season", String(params.season));
        qs.set("episode", String(params.episode));
      }
      if (params.movieId) qs.set("movieId", params.movieId);
      if (params.seriesId) qs.set("seriesId", params.seriesId);
      if (params.episodeId) qs.set("episodeId", params.episodeId);

      const requestUrl = `/api/rivestream/play?${qs.toString()}`;
      try {
        let res = await fetch(requestUrl, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        });
        if (res.status === 401) {
          const refreshed = await supabase.auth.refreshSession().catch(() => null);
          const nextToken = refreshed?.data?.session?.access_token;
          if (nextToken && nextToken !== accessToken) {
            res = await fetch(requestUrl, {
              method: "GET",
              headers: {
                Authorization: `Bearer ${nextToken}`,
              },
            });
          }
        }
        const json = (await res.json().catch(() => null)) as RiveStreamPlayApiResponse | null;
        if (!json) {
          return {
            success: false,
            provider: "rivestream",
            code: "VALIDATION_ERROR",
            error: "Unable to reach the playback service. Please try again.",
          };
        }
        return json;
      } catch {
        return {
          success: false,
          provider: "rivestream",
          code: "VALIDATION_ERROR",
          error: "Network error while preparing playback. Tap Retry or switch sources.",
        };
      }
    },
  });
}

export function PlaybackSourceSelector({
  sources,
  activeSource,
  onSelectSource,
  className,
}: {
  sources: PlaybackSourceOption[];
  activeSource: PlaybackSourceId;
  onSelectSource: (source: PlaybackSourceId) => void;
  className?: string;
}) {
  // Ensure activeSource falls back gracefully if current selection becomes unavailable
  const activeOption = useMemo(
    () => sources.find((s) => s.id === activeSource) ?? sources[0] ?? null,
    [sources, activeSource],
  );

  useEffect(() => {
    if (sources.length > 0 && !sources.some((s) => s.id === activeSource)) {
      const first = sources[0];
      if (first) onSelectSource(first.id);
    }
  }, [activeSource, onSelectSource, sources]);

  // Only render selector when more than one enabled source is available for this title
  if (sources.length <= 1 || !activeOption) {
    return null;
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="playback-source-selector"
          aria-label="Select playback source"
          className={cn(
            "inline-flex h-9 max-w-[200px] shrink-0 items-center gap-1.5 rounded-lg border border-white/20 bg-black/65 px-2.5 text-xs font-medium text-white backdrop-blur-sm transition hover:bg-white/15 sm:max-w-[240px] sm:px-3",
            className,
          )}
        >
          <Server className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">{activeOption.label}</span>
          <ChevronDown className="size-3.5 shrink-0 opacity-75" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="z-50 w-60 border-white/15 bg-zinc-950/95 text-white backdrop-blur-md"
      >
        <DropdownMenuLabel className="text-xs font-semibold tracking-wider text-white/60 uppercase">
          Playback Source
        </DropdownMenuLabel>
        <DropdownMenuSeparator className="bg-white/10" />
        {sources.map((source) => {
          const isSelected = source.id === activeOption.id;
          return (
            <DropdownMenuItem
              key={source.id}
              data-testid={`playback-source-option-${source.id}`}
              onSelect={() => onSelectSource(source.id)}
              className="flex cursor-pointer items-start justify-between gap-2 rounded-md py-2 focus:bg-white/10 focus:text-white"
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-white">{source.label}</p>
                <p className="truncate text-xs text-white/60">{source.description}</p>
              </div>
              {isSelected && <Check className="mt-0.5 size-4 shrink-0 text-primary" />}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
