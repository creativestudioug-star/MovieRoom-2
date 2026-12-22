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
  const imageSrc = toCdnAssetUrl(item.thumbnailUrl || item.posterUrl || undefined);
  const epCode = formatEpisodeCode(item.seasonNumber, item.episodeNumber);
  const displayTitle = item.mediaType === "episode" ? item.seriesTitle || item.title : item.title;

  return (
    <article
      data-testid="recently-watched-card"
      className="group relative flex w-[216px] shrink-0 flex-col overflow-hidden rounded-xl border border-border/75 bg-surface/85 transition-colors hover:border-primary/50 sm:w-[240px]"
    >
      <div className="relative aspect-video w-full overflow-hidden bg-black">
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
              referrerPolicy="no-referrer"
              className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
            />
          ) : (
            <div className="flex size-full items-center justify-center bg-muted/40 text-muted-foreground">
              {item.mediaType === "episode" ? (
                <Tv className="size-8 opacity-50" />
              ) : (
                <Film className="size-8 opacity-50" />
              )}
            </div>
          )}
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-transparent" />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity group-hover:opacity-100"
          >
            <span className="flex size-10 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-lg">
              <Play className="ml-0.5 size-4 fill-current" />
            </span>
          </span>
        </button>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove(item.itemKey);
          }}
          aria-label={`Remove ${displayTitle} from Recently Watched`}
          title="Remove from Recently Watched"
          className="absolute right-1.5 top-1.5 z-10 flex size-8 cursor-pointer items-center justify-center rounded-full bg-black/75 text-white/80 backdrop-blur-sm transition hover:bg-destructive hover:text-white active:scale-95"
        >
          <X className="size-3.5" />
        </button>

        {!item.completed && item.progressPercent > 0 && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-white/20">
            <div className="h-full bg-primary/90" style={{ width: `${item.progressPercent}%` }} />
          </div>
        )}
      </div>

      <button
        type="button"
        onClick={() => onPlayAgain(item)}
        className="flex flex-1 cursor-pointer flex-col p-2.5 text-left"
      >
        <h3 className="truncate text-sm font-semibold text-foreground group-hover:text-primary">
          {displayTitle}
        </h3>
        <p className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-muted-foreground">
          {item.completed && <CheckCircle2 className="size-3.5 shrink-0 text-emerald-400" />}
          <span className="truncate">
            {item.mediaType === "episode"
              ? `${epCode ?? "Episode"}${item.episodeTitle ? ` · ${item.episodeTitle}` : ""}`
              : item.completed
                ? "Watched · Play again"
                : `${item.progressPercent}% watched`}
          </span>
        </p>
      </button>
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
    el.scrollBy({ left: dir * Math.max(280, Math.floor(el.clientWidth * 0.78)), behavior: "smooth" });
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
      className="mx-auto max-w-[1600px] px-4 md:px-8"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="font-display text-2xl tracking-wide text-foreground sm:text-3xl">
          Recently Watched
        </h2>
        <div className="hidden items-center gap-1.5 sm:flex">
          <button
            type="button"
            onClick={() => scrollRail(-1)}
            aria-label="Scroll Recently Watched left"
            className="flex size-9 items-center justify-center rounded-lg border border-border bg-surface/90 text-muted-foreground transition hover:border-primary/60 hover:text-foreground"
          >
            <ChevronLeft className="size-4" />
          </button>
          <button
            type="button"
            onClick={() => scrollRail(1)}
            aria-label="Scroll Recently Watched right"
            className="flex size-9 items-center justify-center rounded-lg border border-border bg-surface/90 text-muted-foreground transition hover:border-primary/60 hover:text-foreground"
          >
            <ChevronRight className="size-4" />
          </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        className="flex gap-3 overflow-x-auto pb-2 scrollbar-none"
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
