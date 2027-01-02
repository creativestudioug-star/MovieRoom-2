import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import {
  ChevronLeft,
  ChevronRight,
  Info,
  Play,
  Star,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  POSTER_GRID_CLASS,
  POSTER_RAIL_ITEM_CLASS,
  PosterCardSkeleton,
  UnifiedPosterCard,
} from "@/components/ms/PosterCardFrame";
import { markPlayClickStart, warmAxisStream } from "@/lib/stream-warm";
import { useWatchProgressForTitle } from "@/hooks/use-watch-history";
import type { AxisSubject } from "@/lib/yocinema-axis.functions";
import { cn } from "@/lib/utils";

export function formatAxisDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "";
  const totalMin = Math.round(seconds / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function extractAxisYear(releaseDate?: string): string {
  if (!releaseDate) return "";
  const m = /^(\d{4})/.exec(releaseDate.trim());
  return m?.[1] ?? "";
}

export const AxisHeroCarousel = memo(function AxisHeroCarousel({
  banners,
  autoRotateMs = 9000,
}: {
  banners: AxisSubject[];
  autoRotateMs?: number;
}) {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const items = banners.slice(0, 8);

  useEffect(() => {
    if (items.length <= 1 || paused) return;
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      setIndex((i) => (i + 1) % items.length);
    }, autoRotateMs);
    return () => window.clearInterval(timer);
  }, [items.length, autoRotateMs, paused]);

  const active = items.length > 0 ? items[index % items.length]! : null;

  if (!active) return null;
  const year = extractAxisYear(active.releaseDate);
  const genres = active.genre
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean)
    .slice(0, 3);
  const bgUrl = active.bannerImage || active.cover;

  const warmHeroWatch = () => {
    if (!active.detailPath) return;
    warmAxisStream({
      detailPath: active.detailPath,
      type: active.type === "tv" ? "tv" : "movie",
      ...(active.type === "tv" ? { season: 1, episode: 1 } : {}),
    });
  };

  return (
    <section
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      className="relative min-h-[62vh] w-full overflow-hidden bg-background sm:min-h-[70vh] lg:min-h-[76vh]"
    >
      {bgUrl && (
        <img
          key={active.subjectId || active.detailPath}
          src={bgUrl}
          alt=""
          loading="eager"
          fetchPriority="high"
          decoding="async"
          referrerPolicy="no-referrer"
          className="absolute inset-0 size-full object-cover object-center opacity-55"
        />
      )}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-background via-background/75 to-background/20" />
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-background via-background/35 to-background/60" />
      <Link
        to="/watch/title/$detailPath"
        params={{ detailPath: active.detailPath }}
        search={{
          type: active.type === "tv" ? "tv" : "movie",
          ...(active.type === "tv" ? { season: 1, episode: 1 } : {}),
        }}
        aria-label={`Open ${active.title}`}
        onMouseEnter={warmHeroWatch}
        onFocus={warmHeroWatch}
        onClick={() => markPlayClickStart()}
        className="absolute inset-0 z-[1] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
      />

      <div className="pointer-events-none relative z-10 mx-auto flex min-h-[62vh] max-w-[1600px] flex-col justify-end px-4 pb-12 pt-24 sm:min-h-[70vh] md:px-8 lg:min-h-[76vh] lg:pb-16">
        <div className="max-w-2xl space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-muted-foreground">
            <span className="inline-flex items-center gap-1 rounded bg-primary/20 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-primary">
              {active.type === "tv" ? "TV Series" : "Original Audio"}
            </span>
            {active.imdbRating && Number(active.imdbRating) > 0 && (
              <span className="inline-flex items-center gap-1 font-semibold text-foreground">
                <Star className="size-3.5 fill-gold text-gold" />
                {Number(active.imdbRating).toFixed(1)}
              </span>
            )}
            {year && <span>{year}</span>}
            {active.country && <span>· {active.country}</span>}
            {active.duration > 0 && <span>· {formatAxisDuration(active.duration)}</span>}
          </div>

          <h1 className="font-display text-4xl leading-[0.95] tracking-wide text-foreground sm:text-5xl md:text-6xl">
            {active.title}
          </h1>

          {genres.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {genres.map((g) => (
                <span
                  key={g}
                  className="rounded border border-border/80 bg-surface/80 px-2.5 py-0.5 text-xs text-muted-foreground"
                >
                  {g}
                </span>
              ))}
            </div>
          )}

          {active.description && (
            <p className="line-clamp-3 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-base">
              {active.description}
            </p>
          )}

          <div className="pointer-events-auto flex flex-wrap items-center gap-3 pt-1">
            <Button asChild variant="hero" size="lg">
              <Link
                to="/watch/title/$detailPath"
                params={{ detailPath: active.detailPath }}
                search={{
                  type: active.type === "tv" ? "tv" : "movie",
                  ...(active.type === "tv" ? { season: 1, episode: 1 } : {}),
                }}
                onMouseEnter={warmHeroWatch}
                onFocus={warmHeroWatch}
                onClick={() => markPlayClickStart()}
              >
                <Play className="size-4 fill-current" /> Watch Now
              </Link>
            </Button>
            <Button asChild variant="glass" size="lg">
              <Link to="/title/$detailPath" params={{ detailPath: active.detailPath }}>
                <Info className="size-4" /> More Info
              </Link>
            </Button>
          </div>
        </div>

        {items.length > 1 && (
          <div className="pointer-events-auto mt-6 flex items-center gap-2">
            {items.map((item, idx) => (
              <button
                key={item.subjectId || item.detailPath}
                type="button"
                aria-label={`Show ${item.title}`}
                onClick={() => setIndex(idx)}
                className={cn(
                  "h-1.5 rounded-full transition-all",
                  idx === index % items.length
                    ? "w-8 bg-primary"
                    : "w-2 bg-white/30 hover:bg-white/60",
                )}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
});

export const AxisSubjectCard = memo(function AxisSubjectCard({
  item,
  className,
  priority = false,
}: {
  item: AxisSubject;
  className?: string;
  priority?: boolean;
}) {
  const year = extractAxisYear(item.releaseDate);
  const watchStatus = useWatchProgressForTitle({
    detailPath: item.detailPath,
    mediaType: item.type === "tv" ? "series" : "movie",
  });
  const ratingNum = Number(item.imdbRating);
  const firstGenre = item.genre.split(",")[0]?.trim() || null;
  const metaText = [item.country || null, firstGenre].filter(Boolean).join(" · ") || null;
  const secondaryMeta = [
    item.genre
      .split(",")
      .map((g) => g.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(" · "),
    item.duration > 0 ? formatAxisDuration(item.duration) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <UnifiedPosterCard
      title={item.title}
      mediaType={item.type === "tv" ? "tv" : "movie"}
      posterUrl={item.cover || null}
      rating={Number.isFinite(ratingNum) && ratingNum > 0 ? ratingNum : null}
      year={year || null}
      metaText={metaText}
      description={item.description || null}
      secondaryMeta={secondaryMeta || null}
      ctaLabel={item.type === "tv" ? "Watch Series" : "Watch Now"}
      priority={priority}
      watchStatus={watchStatus}
      className={className}
      renderWrapper={({ className: cardClassName, tiltHandlers, children }) => (
        <Link
          to="/title/$detailPath"
          params={{ detailPath: item.detailPath }}
          draggable={false}
          {...tiltHandlers}
          className={cardClassName}
        >
          {children}
        </Link>
      )}
    />
  );
});

export const AxisSubjectRail = memo(function AxisSubjectRail({
  title,
  items,
  action,
  loading = false,
  priority = false,
  defer = false,
}: {
  title: string;
  items: AxisSubject[];
  action?: ReactNode;
  loading?: boolean;
  priority?: boolean;
  defer?: boolean;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(!defer);

  useEffect(() => {
    if (!defer || visible) return;
    const node = sectionRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [defer, visible]);

  if (!loading && items.length === 0) return null;

  const scroll = (dir: -1 | 1) => {
    const el = scroller.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(320, el.clientWidth * 0.75), behavior: "smooth" });
  };

  return (
    <section ref={sectionRef} className={cn("mx-auto max-w-[1600px] px-4 md:px-8", !priority && "cv-row")}>
      <div className="mb-1 flex items-center justify-between gap-3 sm:mb-2">
        <h2 className="font-display text-xl tracking-wide text-foreground sm:text-2xl">{title}</h2>
        <div className="flex items-center gap-2">
          {action}
          <div className="hidden items-center gap-1 sm:flex">
            <button
              type="button"
              aria-label={`Scroll ${title} left`}
              onClick={() => scroll(-1)}
              className="flex size-8 items-center justify-center rounded-md border border-border bg-surface text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
            >
              <ChevronLeft className="size-4" />
            </button>
            <button
              type="button"
              aria-label={`Scroll ${title} right`}
              onClick={() => scroll(1)}
              className="flex size-8 items-center justify-center rounded-md border border-border bg-surface text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
        </div>
      </div>

      <div
        ref={scroller}
        className="ms-coverflow-track -mx-2 -my-2 flex snap-x gap-2.5 overflow-x-auto px-2 py-4 scrollbar-none sm:gap-3 sm:py-5 md:gap-4"
      >
        {loading
          ? Array.from({ length: 7 }).map((_, i) => (
              <div key={i} className={POSTER_RAIL_ITEM_CLASS}>
                <PosterCardSkeleton />
              </div>
            ))
          : !visible
            ? Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className={POSTER_RAIL_ITEM_CLASS}>
                  <div aria-hidden className="aspect-[2/3] w-full rounded-xl bg-muted/60" />
                </div>
              ))
            : items.map((item, idx) => (
                <div
                  key={item.subjectId || item.detailPath}
                  className={POSTER_RAIL_ITEM_CLASS}
                >
                  <AxisSubjectCard item={item} priority={priority && idx < 4} />
                </div>
              ))}
      </div>
    </section>
  );
});

export const AxisSubjectGrid = memo(function AxisSubjectGrid({
  items,
  loading = false,
  emptyMessage = "No titles found matching your filters.",
}: {
  items: AxisSubject[];
  loading?: boolean;
  emptyMessage?: string;
}) {
  if (loading) {
    return (
      <div className={POSTER_GRID_CLASS}>
        {Array.from({ length: 12 }).map((_, i) => (
          <PosterCardSkeleton key={i} />
        ))}
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-surface/60 px-6 py-16 text-center">
        <p className="text-sm text-muted-foreground">{emptyMessage}</p>
      </div>
    );
  }

  return (
    <div className={POSTER_GRID_CLASS}>
      {items.map((item, idx) => (
        <AxisSubjectCard
          key={item.subjectId || item.detailPath}
          item={item}
          priority={idx < 6}
        />
      ))}
    </div>
  );
});

export const AxisHomeSkeleton = memo(function AxisHomeSkeleton() {
  return (
    <div className="pb-14" aria-busy="true" aria-label="Loading catalogue">
      <section className="relative min-h-[62vh] w-full overflow-hidden bg-surface/60 sm:min-h-[70vh] lg:min-h-[76vh]">
        <div className="absolute inset-0 shimmer opacity-40" />
        <div className="relative z-10 mx-auto flex min-h-[62vh] max-w-[1600px] flex-col justify-end px-4 pb-12 pt-24 sm:min-h-[70vh] md:px-8 lg:min-h-[76vh] lg:pb-16">
          <div className="max-w-2xl space-y-4">
            <div className="h-5 w-44 rounded bg-muted/80 shimmer" />
            <div className="h-12 w-3/4 rounded-lg bg-muted/80 shimmer sm:h-14" />
            <div className="flex gap-2">
              <div className="h-6 w-20 rounded bg-muted/70 shimmer" />
              <div className="h-6 w-24 rounded bg-muted/70 shimmer" />
              <div className="h-6 w-16 rounded bg-muted/70 shimmer" />
            </div>
            <div className="h-14 w-full max-w-xl rounded bg-muted/60 shimmer" />
            <div className="flex gap-3 pt-1">
              <div className="h-11 w-36 rounded-lg bg-muted/80 shimmer" />
              <div className="h-11 w-32 rounded-lg bg-muted/60 shimmer" />
            </div>
          </div>
        </div>
      </section>

      <div className="relative z-10 mt-6 space-y-8 sm:-mt-6 md:space-y-10">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 md:px-8">
          <div className="flex flex-wrap gap-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="h-8 w-24 rounded-md bg-muted/70 shimmer" />
            ))}
          </div>
          <div className="h-9 w-full rounded-lg bg-muted/70 shimmer sm:w-72" />
        </div>

        <AxisSubjectRail title="Trending Now" items={[]} loading priority />
        <AxisSubjectRail title="Popular Movies & Series" items={[]} loading />
      </div>
    </div>
  );
});
