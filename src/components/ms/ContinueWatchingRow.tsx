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
  const imageSrc = toCdnAssetUrl(item.thumbnailUrl || item.posterUrl || undefined);
  const epCode = formatEpisodeCode(item.seasonNumber, item.episodeNumber);
  const displayTitle = item.mediaType === "episode" ? item.seriesTitle || item.title : item.title;
  const remainingLabel = item.isNextEpisodeOffer
    ? "Next episode ready"
    : item.remainingSeconds > 0
      ? formatRemainingTime(item.remainingSeconds)
      : null;

  return (
    <article
      data-testid="continue-watching-card"
      className="group relative flex w-[268px] shrink-0 flex-col overflow-hidden rounded-xl border border-border/80 bg-surface/95 shadow-card transition-colors hover:border-primary/60 sm:w-[304px]"
    >
      {/* Thumbnail / Poster area */}
      <div className="relative aspect-video w-full overflow-hidden bg-black">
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
            <div className="flex size-full items-center justify-center bg-muted/40 text-muted-foreground">
              {item.mediaType === "episode" ? (
                <Tv className="size-10 opacity-50" />
              ) : (
                <Film className="size-10 opacity-50" />
              )}
            </div>
          )}
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/85 via-black/25 to-transparent" />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-85 transition-opacity group-hover:opacity-100"
          >
            <span className="flex size-11 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-lg shadow-black/50 transition-transform duration-200 group-hover:scale-105">
              <Play className="ml-0.5 size-5 fill-current" />
            </span>
          </span>
        </button>

        {/* Remove from Continue Watching */}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove(item.sourceItemKey);
          }}
          aria-label={`Remove ${displayTitle} from Continue Watching`}
          title="Remove from Continue Watching"
          className="absolute right-2 top-2 z-10 flex size-9 cursor-pointer items-center justify-center rounded-full bg-black/75 text-white/85 backdrop-blur-sm transition hover:bg-destructive hover:text-white active:scale-95"
        >
          <X className="size-4" />
        </button>

        {/* Remaining time / Up Next indicator flush at bottom of thumbnail */}
        {remainingLabel && (
          <span className="pointer-events-none absolute bottom-2.5 right-2.5 rounded bg-black/80 px-2 py-0.5 text-[11px] font-medium text-white tabular-nums">
            {remainingLabel}
          </span>
        )}

        {/* Playback progress bar */}
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-white/20"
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
      </div>

      {/* Content metadata & action buttons */}
      <div className="flex flex-1 flex-col gap-2.5 p-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold text-foreground sm:text-[15px]">
            {displayTitle}
          </h3>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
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

        <div className="mt-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => onContinue(item)}
            className="inline-flex h-10 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground transition hover:bg-primary/90 active:scale-[0.98]"
          >
            <Play className="size-3.5 fill-current" />
            {item.isNextEpisodeOffer ? "Play Next" : "Continue Watching"}
          </button>

          {item.mediaType === "movie" && (
            <button
              type="button"
              onClick={() => onStartOver(item)}
              aria-label={`Start ${displayTitle} from beginning`}
              title="Start from beginning"
              className="inline-flex h-10 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg border border-border bg-background/70 px-2.5 text-xs font-medium text-muted-foreground transition hover:border-primary/60 hover:text-foreground active:scale-[0.98]"
            >
              <RotateCcw className="size-3.5" />
              <span className="hidden sm:inline">Restart</span>
            </button>
          )}
        </div>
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
    el.scrollBy({ left: dir * Math.max(300, Math.floor(el.clientWidth * 0.78)), behavior: "smooth" });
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
      className="mx-auto max-w-[1600px] px-4 md:px-8"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="font-display text-2xl tracking-wide text-foreground sm:text-3xl">
          Continue Watching
        </h2>
        <div className="hidden items-center gap-1.5 sm:flex">
          <button
            type="button"
            onClick={() => scrollRail(-1)}
            aria-label="Scroll Continue Watching left"
            className="flex size-9 items-center justify-center rounded-lg border border-border bg-surface/90 text-muted-foreground transition hover:border-primary/60 hover:text-foreground"
          >
            <ChevronLeft className="size-4" />
          </button>
          <button
            type="button"
            onClick={() => scrollRail(1)}
            aria-label="Scroll Continue Watching right"
            className="flex size-9 items-center justify-center rounded-lg border border-border bg-surface/90 text-muted-foreground transition hover:border-primary/60 hover:text-foreground"
          >
            <ChevronRight className="size-4" />
          </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        className="flex gap-3.5 overflow-x-auto pb-2 scrollbar-none"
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
