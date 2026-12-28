import { useRef } from "react";
import { useRouter } from "@tanstack/react-router";
import { CheckCircle2, ChevronLeft, ChevronRight, Film, Play, Tv, X } from "lucide-react";
import { useWatchHistory } from "@/hooks/use-watch-history";
import {
  buildStartFromBeginningUrl,
  formatEpisodeCode,
  type RecentlyWatchedEntry,
  type WatchCatalogKind,
} from "@/lib/watch-history";
import { toCdnAssetUrl } from "@/lib/cdn";
import { POSTER_RAIL_ITEM_CLASS } from "./PosterCardFrame";

type RecentlyWatchedRowProps = {
  catalog?: WatchCatalogKind | "all";
};

function RecentlyWatchedCard({
  item,
  onPlayAgain,
  onRemove,
}: {
  item: RecentlyWatchedEntry;
  onPlayAgain: (entry: RecentlyWatchedEntry) => void;
  onRemove: (itemKey: string) => void;
}) {
  const imageSrc = toCdnAssetUrl(item.posterUrl || item.thumbnailUrl || undefined);
  const epCode = formatEpisodeCode(item.seasonNumber, item.episodeNumber);
  const displayTitle = item.mediaType === "episode" ? item.seriesTitle || item.title : item.title;

  return (
    <article
      data-testid="recently-watched-card"
      className={`${POSTER_RAIL_ITEM_CLASS} group relative aspect-[2/3] overflow-hidden rounded-xl bg-muted ring-1 ring-border/70 transition-all hover:ring-primary/60`}
    >
      <button
        type="button"
        onClick={() => onPlayAgain(item)}
        aria-label={`Watch ${displayTitle} again`}
        className="block size-full cursor-pointer text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        {imageSrc ? (
          <img
            src={imageSrc}
            alt={displayTitle}
            loading="lazy"
            decoding="async"
            width={400}
            height={600}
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
        <div className="pointer-events-none absolute inset-0 bg-card-fade" />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity group-hover:opacity-100"
        >
          <span className="flex size-9 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-lg">
            <Play className="ml-0.5 size-4 fill-current" />
          </span>
        </span>
      </button>

      {item.completed && (
        <span className="pointer-events-none absolute left-1.5 top-1.5 flex items-center gap-1 rounded-md bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-400 backdrop-blur-sm sm:left-2 sm:top-2">
          <CheckCircle2 className="size-3 shrink-0" />
          <span>Watched</span>
        </span>
      )}

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRemove(item.itemKey);
        }}
        aria-label={`Remove ${displayTitle} from Recently Watched`}
        title="Remove from Recently Watched"
        className="absolute right-1.5 top-1.5 z-10 flex size-7 cursor-pointer items-center justify-center rounded-full bg-black/75 text-white/80 backdrop-blur-sm transition hover:bg-destructive hover:text-white active:scale-95 sm:right-2 sm:top-2"
      >
        <X className="size-3.5" />
      </button>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 p-2.5 sm:p-3">
        <h3 className="line-clamp-2 font-display text-lg leading-tight text-foreground sm:text-xl">
          {displayTitle}
        </h3>
        <p className="mt-0.5 truncate text-[11px] text-muted-foreground sm:text-xs">
          {item.mediaType === "episode"
            ? `${epCode ?? "Episode"}${item.episodeTitle ? ` · ${item.episodeTitle}` : ""}`
            : item.completed
              ? "Play again"
              : `${item.progressPercent}% watched`}
        </p>
      </div>

      {!item.completed && item.progressPercent > 0 && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-white/25">
          <div className="h-full bg-primary/90" style={{ width: `${item.progressPercent}%` }} />
        </div>
      )}
    </article>
  );
}

export function RecentlyWatchedRow({ catalog = "all" }: RecentlyWatchedRowProps) {
  const router = useRouter();
  const scrollRef = useRef<HTMLDivElement>(null);
  const { recentlyWatched, removeFromHistory } = useWatchHistory({ catalog });

  // Hide completely when empty
  if (recentlyWatched.length === 0) return null;

  const scrollRail = (dir: -1 | 1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(280, Math.floor(el.clientWidth * 0.8)), behavior: "smooth" });
  };

  const handlePlayAgain = (entry: RecentlyWatchedEntry) => {
    const targetUrl = entry.completed
      ? buildStartFromBeginningUrl(entry.watchUrl)
      : entry.watchUrl;
    void Promise.resolve(router.navigate({ href: targetUrl })).catch(() => {
      if (typeof window !== "undefined") window.location.assign(targetUrl);
    });
  };

  return (
    <section
      aria-label="Recently Watched"
      data-testid="recently-watched-section"
      className="group/row relative"
    >
      <div className="mb-1 flex items-end justify-between gap-3 px-4 sm:mb-2 md:px-8">
        <h2 className="min-w-0 truncate text-xl sm:text-2xl md:text-3xl">
          Recently Watched
        </h2>
        <div className="hidden items-center gap-1.5 sm:flex">
          <button
            type="button"
            onClick={() => scrollRail(-1)}
            aria-label="Scroll Recently Watched left"
            className="flex size-8 items-center justify-center rounded-lg border border-border bg-surface/90 text-muted-foreground transition hover:border-primary/60 hover:text-foreground"
          >
            <ChevronLeft className="size-4" />
          </button>
          <button
            type="button"
            onClick={() => scrollRail(1)}
            aria-label="Scroll Recently Watched right"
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
        {recentlyWatched.map((item) => (
          <RecentlyWatchedCard
            key={item.itemKey}
            item={item}
            onPlayAgain={handlePlayAgain}
            onRemove={(key) => void removeFromHistory(key)}
          />
        ))}
      </div>
    </section>
  );
}
