import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Movie } from "@/lib/catalog";
import { cn } from "@/lib/utils";
import { MovieCard, MovieCardSkeleton } from "./MovieCard";
import { POSTER_RAIL_ITEM_CLASS } from "./PosterCardFrame";

export const MovieRow = memo(function MovieRow({
  title,
  movies = [],
  loading,
  action,
  priority = false,
  defer = false,
}: {
  title: string;
  movies?: Movie[];
  loading?: boolean;
  action?: ReactNode;
  /** Marks first visible cards as high priority (use only for the top row). */
  priority?: boolean;
  /** Defers mounting offscreen poster images until scrolled near the viewport. */
  defer?: boolean;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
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

  const list = Array.isArray(movies) ? movies : [];

  const scroll = (dir: number) =>
    scrollerRef.current?.scrollBy({ left: dir * scrollerRef.current.clientWidth * 0.8, behavior: "smooth" });

  if (!loading && list.length === 0) return null;

  return (
    <section ref={sectionRef} className={cn("group/row relative", !priority && "cv-row")}>
      <div className="mb-1 flex items-end justify-between gap-3 px-4 sm:mb-2 md:px-8">
        <h2 className="min-w-0 truncate text-xl sm:text-2xl md:text-3xl">{title}</h2>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      <div className="relative">
        <button
          type="button"
          onClick={() => scroll(-1)}
          aria-label={`Scroll ${title} left`}
          className="pointer-events-none absolute left-0 top-0 z-40 hidden h-full w-11 items-center justify-center bg-gradient-to-r from-background via-background/70 to-transparent opacity-0 transition-opacity hover:text-primary group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 md:flex"
        >
          <ChevronLeft className="size-8" />
        </button>
        <div
          ref={scrollerRef}
          className="ms-coverflow-track scrollbar-none -my-2 flex snap-x gap-2.5 overflow-x-auto px-4 py-4 sm:gap-3 sm:py-5 md:gap-4 md:px-8"
        >
          {loading
            ? Array.from({ length: 7 }).map((_, i) => (
                <div key={i} className={POSTER_RAIL_ITEM_CLASS}>
                  <MovieCardSkeleton />
                </div>
              ))
            : !visible
              ? Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className={POSTER_RAIL_ITEM_CLASS}>
                    <div aria-hidden className="aspect-[2/3] w-full rounded-xl bg-muted/60" />
                  </div>
                ))
              : list.map((m, idx) => (
                  <div key={m.id} data-coverflow-item className={POSTER_RAIL_ITEM_CLASS}>
                    <MovieCard movie={m} priority={priority && idx < 4} />
                  </div>
                ))}
        </div>
        <button
          type="button"
          onClick={() => scroll(1)}
          aria-label={`Scroll ${title} right`}
          className="pointer-events-none absolute right-0 top-0 z-40 hidden h-full w-11 items-center justify-center bg-gradient-to-l from-background via-background/70 to-transparent opacity-0 transition-opacity hover:text-primary group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 md:flex"
        >
          <ChevronRight className="size-8" />
        </button>
      </div>
    </section>
  );
});
