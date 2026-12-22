import { useRef } from "react";
import { useRouter } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Film, Play, RotateCcw, Tv, X } from "lucide-react";
import { useWatchHistory } from "@/hooks/use-watch-history";
import {
  buildStartFromBeginningUrl,
  formatEpisodeCode,
  formatRemainingTime,
  type ContinueWatchingEntry,
  type WatchCatalogKind,
} from "@/lib/watch-history";
import { toCdnAssetUrl } from "@/lib/cdn";
import { POSTER_RAIL_ITEM_CLASS } from "./PosterCardFrame";

type ContinueWatchingRowProps = {
  catalog?: WatchCatalogKind | "all";
};

function ContinueWatchingCard({
  item,
  onContinue,
  onStartOver,
  onRemove,
}: {
  item: ContinueWatchingEntry;
  onContinue: (entry: ContinueWatchingEntry) => void;
  onStartOver: (entry: ContinueWatchingEntry) => void;
  onRemove: (sourceItemKey: string) => void;
}) {
  const imageSrc = toCdnAssetUrl(item.posterUrl || item.thumbnailUrl || undefined);
  const epCode = formatEpisodeCode(item.seasonNumber, item.episodeNumber);
  const displayTitle = item.mediaType === "episode" ? item.seriesTitle || item.title : item.title;
  const remainingLabel = item.isNextEpisodeOffer
    ? "Up Next"
    : item.remainingSeconds > 0
      ? formatRemainingTime(item.remainingSeconds)
      : null;

  return (
    <article
      data-testid="continue-watching-card"
      className={`${POSTER_RAIL_ITEM_CLASS} group relative aspect-[2/3] overflow-hidden rounded-xl bg-muted ring-1 ring-border/70 transition-all hover:ring-primary/70`}
    >
      {/* Full-bleed portrait poster click target */}
      <button
        type="button"
        onClick={() => onContinue(item)}
        className="block size-full cursor-pointer text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        aria-label={
          item.isNextEpisodeOffer
            ? `Play next episode of ${displayTitle}`
            : `Continue watching ${displayTitle}`
        }
      >
        {imageSrc ? (
          <img
            src={imageSrc}
            alt={displayTitle}
            loading="eager"
            decoding="async"
            referrerPolicy="no-referrer"
            className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          />
        ) : (
          <div className="flex size-full items-center justify-center bg-gradient-to-b from-surface to-background text-muted-foreground/50">
            {item.mediaType === "episode" ? (
              <Tv className="size-9" />
            ) : (
              <Film className="size-9" />
            )}
          </div>
        )}
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/95 via-black/35 to-black/15" />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex items-center justify-center pb-10 opacity-80 transition-opacity group-hover:opacity-100"
        >
          <span className="flex size-9 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-lg shadow-black/50 transition-transform duration-200 group-hover:scale-105">
            <Play className="ml-0.5 size-4 fill-current" />
          </span>
        </span>
      </button>

      {/* Remaining time / Up Next badge top-left */}
      {remainingLabel && (
        <span className="pointer-events-none absolute left-1.5 top-1.5 rounded-md bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-white tabular-nums backdrop-blur-sm sm:left-2 sm:top-2">
          {remainingLabel}
        </span>
      )}

      {/* Remove from Continue Watching top-right */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRemove(item.sourceItemKey);
        }}
        aria-label={`Remove ${displayTitle} from Continue Watching`}
        title="Remove from Continue Watching"
        className="absolute right-1.5 top-1.5 z-10 flex size-7 cursor-pointer items-center justify-center rounded-full bg-black/75 text-white/85 backdrop-blur-sm transition hover:bg-destructive hover:text-white active:scale-95 sm:right-2 sm:top-2"
      >
        <X className="size-3.5" />
      </button>

      {/* Overlaid metadata & compact action buttons at bottom of poster */}
      <div className="pointer-events-none absolute inset-x-0 bottom-1.5 z-10 flex flex-col gap-1.5 px-2 pb-1 sm:px-2.5">
        <div className="min-w-0">
          <h3 className="truncate font-display text-base leading-tight text-white drop-shadow sm:text-lg">
            {displayTitle}
          </h3>
          <p className="truncate text-[10px] text-white/80 sm:text-[11px]">
            {item.mediaType === "episode" ? (
              <>
                {item.isNextEpisodeOffer ? "Up Next · " : ""}
                {epCode ?? "Episode"}
                {item.episodeTitle ? ` · ${item.episodeTitle}` : ""}
              </>
            ) : (
              <span className="tabular-nums">{item.progressPercent}% watched</span>
            )}
          </p>
        </div>

        <div className="pointer-events-auto flex items-center gap-1">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onContinue(item);
            }}
            title={item.isNextEpisodeOffer ? "Play Next Episode" : "Continue Watching"}
            className="inline-flex h-7 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md bg-primary px-2 text-[11px] font-semibold text-primary-foreground shadow transition hover:bg-primary/90 active:scale-[0.98]"
          >
            <Play className="size-3 shrink-0 fill-current" />
            <span className="truncate">{item.isNextEpisodeOffer ? "Play Next" : "Continue"}</span>
          </button>

          {item.mediaType === "movie" && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onStartOver(item);
              }}
              aria-label={`Start ${displayTitle} from beginning`}
              title="Start from beginning"
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-white/20 bg-black/70 text-white/90 backdrop-blur-sm transition hover:border-primary hover:text-white active:scale-[0.98]"
            >
              <RotateCcw className="size-3" />
            </button>
          )}
        </div>
      </div>

      {/* Playback progress bar flush at bottom edge */}
      <div
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-1 bg-white/25"
        role="progressbar"
        aria-valuenow={item.progressPercent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Playback progress"
      >
        <div
          className="h-full bg-primary transition-[width] duration-300"
          style={{ width: `${item.isNextEpisodeOffer ? 0 : Math.max(3, item.progressPercent)}%` }}
        />
      </div>
    </article>
  );
}

export function ContinueWatchingRow({ catalog = "all" }: ContinueWatchingRowProps) {
  const router = useRouter();
  const scrollRef = useRef<HTMLDivElement>(null);
  const { continueWatching, removeFromContinue, resetMovieProgress } = useWatchHistory({ catalog });

  // Hide completely when there are no eligible items
  if (continueWatching.length === 0) return null;

  const scrollRail = (dir: -1 | 1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(280, Math.floor(el.clientWidth * 0.8)), behavior: "smooth" });
  };

  const handleContinue = (entry: ContinueWatchingEntry) => {
    void Promise.resolve(router.navigate({ href: entry.watchUrl })).catch(() => {
      if (typeof window !== "undefined") window.location.assign(entry.watchUrl);
    });
  };

  const handleStartOver = (entry: ContinueWatchingEntry) => {
    void resetMovieProgress(entry.itemKey);
    const startUrl = buildStartFromBeginningUrl(entry.watchUrl);
    void Promise.resolve(router.navigate({ href: startUrl })).catch(() => {
      if (typeof window !== "undefined") window.location.assign(startUrl);
    });
  };

  return (
    <section
      aria-label="Continue Watching"
      data-testid="continue-watching-section"
      className="group/row relative"
    >
      <div className="mb-1 flex items-end justify-between gap-3 px-4 sm:mb-2 md:px-8">
        <h2 className="min-w-0 truncate text-xl sm:text-2xl md:text-3xl">
          Continue Watching
        </h2>
        <div className="hidden items-center gap-1.5 sm:flex">
          <button
            type="button"
            onClick={() => scrollRail(-1)}
            aria-label="Scroll Continue Watching left"
            className="flex size-8 items-center justify-center rounded-lg border border-border bg-surface/90 text-muted-foreground transition hover:border-primary/60 hover:text-foreground"
          >
            <ChevronLeft className="size-4" />
          </button>
          <button
            type="button"
            onClick={() => scrollRail(1)}
            aria-label="Scroll Continue Watching right"
            className="flex size-8 items-center justify-center rounded-lg border border-border bg-surface/90 text-muted-foreground transition hover:border-primary/60 hover:text-foreground"
          >
            <ChevronRight className="size-4" />
          </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        className="scrollbar-none flex snap-x gap-2.5 overflow-x-auto px-4 py-1 sm:gap-3 md:gap-4 md:px-8"
      >
        {continueWatching.map((item) => (
          <ContinueWatchingCard
            key={item.itemKey}
            item={item}
            onContinue={handleContinue}
            onStartOver={handleStartOver}
            onRemove={(key) => void removeFromContinue(key)}
          />
        ))}
      </div>
    </section>
  );
}
