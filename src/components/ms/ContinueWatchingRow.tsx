import { useRef } from "react";
import { useRouter } from "@tanstack/react-router";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Film,
  Info,
  MoreVertical,
  Play,
  RotateCcw,
  Tv,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAuth } from "@/hooks/use-auth";
import { useWatchHistory } from "@/hooks/use-watch-history";
import {
  buildStartFromBeginningUrl,
  DEFAULT_CONTINUE_WATCHING_LIMIT,
  formatEpisodeCode,
  type ContinueWatchingEntry,
  type WatchCatalogKind,
  type WatchMediaType,
} from "@/lib/watch-history";
import { toCdnAssetUrl } from "@/lib/cdn";

type ContinueWatchingRowProps = {
  catalog?: WatchCatalogKind | "all";
  mediaType?: WatchMediaType | "all";
  title?: string;
  limit?: number;
};

const CW_CARD_WIDTH_CLASS = "w-[232px] shrink-0 snap-start sm:w-[276px] md:w-[304px]";

function ContinueWatchingSkeletonCard() {
  return (
    <div className={`${CW_CARD_WIDTH_CLASS} overflow-hidden rounded-xl bg-surface/60 ring-1 ring-border/50`}>
      <div className="aspect-video w-full shimmer" />
      <div className="space-y-2 p-2.5">
        <div className="h-4 w-3/4 rounded shimmer" />
        <div className="h-3 w-1/2 rounded shimmer" />
      </div>
    </div>
  );
}

function ContinueWatchingCard({
  item,
  onContinue,
  onOpenDetails,
  onStartOver,
  onMarkWatched,
  onRemove,
}: {
  item: ContinueWatchingEntry;
  onContinue: (entry: ContinueWatchingEntry) => void;
  onOpenDetails: (entry: ContinueWatchingEntry) => void;
  onStartOver: (entry: ContinueWatchingEntry) => void;
  onMarkWatched: (entry: ContinueWatchingEntry) => void;
  onRemove: (entry: ContinueWatchingEntry) => void;
}) {
  // Prefer landscape backdrop (thumbnailUrl), falling back to poster artwork
  const imageSrc = toCdnAssetUrl(item.thumbnailUrl || item.posterUrl || undefined);
  const epCode = formatEpisodeCode(item.seasonNumber, item.episodeNumber);
  const displayTitle = item.mediaType === "episode" ? item.seriesTitle || item.title : item.title;
  const subLabel =
    item.mediaType === "episode"
      ? [epCode, item.episodeTitle].filter(Boolean).join(" · ")
      : null;
  const statusLabel =
    item.remainingLabel ||
    (item.isNewEpisodeReturn ? "New episode" : item.isNextEpisodeOffer ? "Up next" : "");
  const progressWidth = item.isNextEpisodeOffer ? 0 : Math.max(4, Math.min(99, item.progressPercent));

  return (
    <article
      data-testid="continue-watching-card"
      className={`${CW_CARD_WIDTH_CLASS} group relative flex flex-col overflow-hidden rounded-xl bg-surface/90 ring-1 ring-border/70 transition-all hover:ring-primary/70 focus-within:ring-2 focus-within:ring-primary`}
    >
      {/* Landscape click target -> direct play at saved position */}
      <div className="relative aspect-video w-full overflow-hidden bg-muted">
        <button
          type="button"
          onClick={() => onContinue(item)}
          aria-label={item.ariaLabel}
          className="block size-full cursor-pointer text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
        >
          {imageSrc ? (
            <img
              src={imageSrc}
              alt=""
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.04] group-focus-within:scale-[1.02]"
            />
          ) : (
            <div className="flex size-full items-center justify-center bg-gradient-to-br from-surface to-background text-muted-foreground/50">
              {item.mediaType === "episode" ? (
                <Tv className="size-9" />
              ) : (
                <Film className="size-9" />
              )}
            </div>
          )}

          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-transparent" />

          {/* Hover / focus play icon */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100"
          >
            <span className="flex size-11 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-lg shadow-black/50 transition-transform duration-200 group-hover:scale-105">
              <Play className="ml-0.5 size-5 fill-current" />
            </span>
          </span>
        </button>

        {/* Top-right compact info & actions menu */}
        <div className="absolute right-1.5 top-1.5 z-10 flex items-center gap-1 opacity-90 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenDetails(item);
            }}
            aria-label={`More info about ${displayTitle}`}
            title="Title details"
            className="flex size-7 cursor-pointer items-center justify-center rounded-full bg-black/75 text-white/90 backdrop-blur-sm transition hover:bg-primary hover:text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <Info className="size-3.5" />
          </button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                onClick={(e) => e.stopPropagation()}
                aria-label={`Options for ${displayTitle}`}
                title="More options"
                className="flex size-7 cursor-pointer items-center justify-center rounded-full bg-black/75 text-white/90 backdrop-blur-sm transition hover:bg-primary hover:text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <MoreVertical className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem
                onClick={(e) => {
                  e.stopPropagation();
                  onStartOver(item);
                }}
              >
                <RotateCcw className="mr-2 size-4" />
                Start from beginning
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={(e) => {
                  e.stopPropagation();
                  onMarkWatched(item);
                }}
              >
                <Check className="mr-2 size-4" />
                Mark as watched
              </DropdownMenuItem>
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(item);
                }}
              >
                <X className="mr-2 size-4" />
                Remove from row
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* Thin progress bar flush along bottom edge of artwork */}
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-white/25"
          role="progressbar"
          aria-valuenow={item.isNextEpisodeOffer ? 0 : item.progressPercent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Playback progress"
        >
          <div
            className="h-full bg-primary transition-[width] duration-300"
            style={{ width: `${progressWidth}%` }}
          />
        </div>
      </div>

      {/* Metadata footer */}
      <div className="flex min-w-0 items-start justify-between gap-2 px-2.5 py-2">
        <button
          type="button"
          onClick={() => onContinue(item)}
          className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-none"
        >
          <h3 className="truncate font-display text-base leading-tight text-foreground sm:text-lg">
            {displayTitle}
          </h3>
          {subLabel ? (
            <p className="mt-0.5 truncate text-xs text-muted-foreground">{subLabel}</p>
          ) : null}
        </button>

        {statusLabel && (
          <span className="shrink-0 pt-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
            {statusLabel}
          </span>
        )}
      </div>
    </article>
  );
}

export function ContinueWatchingRow({
  catalog = "all",
  mediaType = "all",
  title = "Continue Watching",
  limit = DEFAULT_CONTINUE_WATCHING_LIMIT,
}: ContinueWatchingRowProps) {
  const router = useRouter();
  const scrollRef = useRef<HTMLDivElement>(null);
  const { user } = useAuth();
  const {
    continueWatching,
    isLoading,
    removeFromContinue,
    unhideFromContinue,
    markAsWatched,
    startFromBeginning,
  } = useWatchHistory({
    catalog,
    mediaType,
    limit,
    useServerList: true,
  });

  // Only show Continue Watching for signed-in users
  if (!user) return null;

  // Hide completely when loaded and empty (no layout jump when items exist)
  if (!isLoading && continueWatching.length === 0) return null;

  const scrollRail = (dir: -1 | 1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({
      left: dir * Math.max(280, Math.floor(el.clientWidth * 0.8)),
      behavior: "smooth",
    });
  };

  const handleContinue = (entry: ContinueWatchingEntry) => {
    void Promise.resolve(router.navigate({ href: entry.watchUrl })).catch(() => {
      if (typeof window !== "undefined") window.location.assign(entry.watchUrl);
    });
  };

  const handleOpenDetails = (entry: ContinueWatchingEntry) => {
    void Promise.resolve(router.navigate({ href: entry.detailUrl })).catch(() => {
      if (typeof window !== "undefined") window.location.assign(entry.detailUrl);
    });
  };

  const handleStartOver = (entry: ContinueWatchingEntry) => {
    void startFromBeginning(entry.sourceItemKey);
    const startUrl = buildStartFromBeginningUrl(entry.watchUrl);
    void Promise.resolve(router.navigate({ href: startUrl })).catch(() => {
      if (typeof window !== "undefined") window.location.assign(startUrl);
    });
  };

  const handleMarkWatched = (entry: ContinueWatchingEntry) => {
    const displayTitle = entry.mediaType === "episode" ? entry.seriesTitle || entry.title : entry.title;
    void markAsWatched(entry.sourceItemKey);
    toast.success(`Marked "${displayTitle}" as watched`);
  };

  const handleRemove = (entry: ContinueWatchingEntry) => {
    const displayTitle = entry.mediaType === "episode" ? entry.seriesTitle || entry.title : entry.title;
    void removeFromContinue(entry.sourceItemKey);
    toast(`Removed "${displayTitle}" from Continue Watching`, {
      action: {
        label: "Undo",
        onClick: () => {
          void unhideFromContinue(entry.sourceItemKey);
        },
      },
    });
  };

  // Avoid flashing skeleton cards when user has zero local history on initial check
  const showSkeleton = isLoading && continueWatching.length === 0;
  if (showSkeleton) {
    return null;
  }

  return (
    <section
      aria-label={title}
      data-testid="continue-watching-section"
      className="group/row relative"
    >
      <div className="mb-1 flex items-end justify-between gap-3 px-4 sm:mb-2 md:px-8">
        <h2 className="min-w-0 truncate text-xl sm:text-2xl md:text-3xl">{title}</h2>
        <div className="hidden items-center gap-1.5 sm:flex">
          <button
            type="button"
            onClick={() => scrollRail(-1)}
            aria-label={`Scroll ${title} left`}
            className="flex size-8 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface/90 text-muted-foreground transition hover:border-primary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <ChevronLeft className="size-4" />
          </button>
          <button
            type="button"
            onClick={() => scrollRail(1)}
            aria-label={`Scroll ${title} right`}
            className="flex size-8 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface/90 text-muted-foreground transition hover:border-primary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <ChevronRight className="size-4" />
          </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        className="scrollbar-none flex snap-x gap-3 overflow-x-auto px-4 py-1 sm:gap-3.5 md:gap-4 md:px-8"
      >
        {showSkeleton
          ? Array.from({ length: 4 }).map((_, idx) => <ContinueWatchingSkeletonCard key={idx} />)
          : continueWatching.map((item) => (
              <ContinueWatchingCard
                key={item.itemKey}
                item={item}
                onContinue={handleContinue}
                onOpenDetails={handleOpenDetails}
                onStartOver={handleStartOver}
                onMarkWatched={handleMarkWatched}
                onRemove={handleRemove}
              />
            ))}
      </div>
    </section>
  );
}
