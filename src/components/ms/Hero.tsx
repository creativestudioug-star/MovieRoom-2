import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Film, Info, Loader2, Play, Star } from "lucide-react";
import { Button } from "@/components/ui/button";
import { rememberMoviePreview, type Movie } from "@/lib/catalog";
import {
  buildImageCandidateUrls,
  buildPosterFallbackUrl,
  buildResponsiveImageProps,
  markCloudflareImageResizingFailed,
} from "@/lib/cdn";
import { formatDuration } from "@/lib/format";
import { warmMovieStream } from "@/lib/stream-warm";
import { useWatchGuard } from "@/hooks/use-watch-guard";
import { useCfImageResizingEnabled } from "./CdnConfigContext";
import { useDataSaver } from "@/lib/data-saver";

const DEFAULT_HERO_ROTATE_MS = 10_000;

export const Hero = memo(function Hero({
  movie,
  movies,
  loading = false,
  autoRotateMs = DEFAULT_HERO_ROTATE_MS,
}: {
  movie: Movie | null | undefined;
  movies?: Movie[] | undefined;
  loading?: boolean | undefined;
  autoRotateMs?: number | undefined;
}) {
  const slides = useMemo(() => {
    const raw = movies && movies.length > 0 ? movies : movie ? [movie] : [];
    const seen = new Set<string>();
    const unique: Movie[] = [];
    for (const item of raw) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      unique.push(item);
    }
    return unique;
  }, [movie, movies]);

  const [activeIndex, setActiveIndex] = useState(0);
  const [hasRotated, setHasRotated] = useState(false);
  const [paused, setPaused] = useState(false);
  const [tabHidden, setTabHidden] = useState(false);
  const { isAuthenticated, checkingKey, openWatch } = useWatchGuard();
  const cfEnvEnabled = useCfImageResizingEnabled();
  const { active: dataSaverActive } = useDataSaver();

  // Keep index valid if the featured list changes length
  const safeIndex = slides.length > 0 ? activeIndex % slides.length : 0;
  const activeMovie = slides[safeIndex] ?? null;

  const goTo = useCallback(
    (index: number) => {
      if (slides.length <= 1) return;
      setHasRotated(true);
      setActiveIndex(((index % slides.length) + slides.length) % slides.length);
    },
    [slides.length],
  );

  // Pause carousel rotation & image preloading while the browser tab is hidden
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => setTabHidden(document.hidden);
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Automatically switch between featured movies every 10 seconds (pauses on hover/focus/hidden tab)
  useEffect(() => {
    if (slides.length <= 1 || paused || tabHidden || autoRotateMs <= 0) return;
    const timer = window.setInterval(() => {
      setHasRotated(true);
      setActiveIndex((prev) => (prev + 1) % slides.length);
    }, autoRotateMs);
    return () => window.clearInterval(timer);
  }, [slides.length, paused, tabHidden, autoRotateMs]);

  const backdropUrl = activeMovie?.backdrop_url;
  const posterUrl = activeMovie?.poster_url;
  const posterFallback = activeMovie
    ? buildPosterFallbackUrl({
        id: activeMovie.id,
        title: activeMovie.title,
        vj: activeMovie.vj_name,
        year: activeMovie.release_year,
        kind: "movie",
      })
    : null;
  const candidates = useMemo(
    () =>
      backdropUrl || posterUrl || posterFallback
        ? buildImageCandidateUrls([backdropUrl, posterUrl, posterFallback])
        : [],
    [backdropUrl, posterUrl, posterFallback],
  );
  const [srcIdx, setSrcIdx] = useState(0);
  const [cfBypassed, setCfBypassed] = useState(false);

  useEffect(() => {
    setSrcIdx(0);
    setCfBypassed(false);
  }, [activeMovie?.id, activeMovie?.backdrop_url, activeMovie?.poster_url]);

  // Preload the next featured movie's backdrop shortly before rotation so it never steals bandwidth from LCP
  useEffect(() => {
    if (
      dataSaverActive ||
      slides.length <= 1 ||
      tabHidden ||
      paused ||
      typeof window === "undefined"
    ) {
      return;
    }
    const conn = (
      navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }
    ).connection;
    if (conn?.saveData || conn?.effectiveType === "slow-2g" || conn?.effectiveType === "2g") {
      return;
    }
    const nextSlide = slides[(safeIndex + 1) % slides.length];
    if (!nextSlide) return;
    const nextCandidates = buildImageCandidateUrls([nextSlide.backdrop_url, nextSlide.poster_url]);
    const nextRaw = nextCandidates[0];
    if (!nextRaw) return;
    const delayMs = Math.max(3_000, autoRotateMs - 3_000);
    const timer = window.setTimeout(() => {
      const nextResponsive = buildResponsiveImageProps(nextRaw, "hero", {
        enabled: cfBypassed ? false : cfEnvEnabled,
        dataSaver: dataSaverActive,
      });
      const img = new window.Image();
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.src = nextResponsive.src;
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [slides, safeIndex, tabHidden, paused, autoRotateMs, cfBypassed, cfEnvEnabled, dataSaverActive]);

  const rawSrc = candidates[srcIdx] ?? "";
  const responsiveHero = useMemo(
    () =>
      rawSrc
        ? buildResponsiveImageProps(rawSrc, "hero", {
            enabled: cfBypassed ? false : cfEnvEnabled,
            dataSaver: dataSaverActive,
          })
        : null,
    [rawSrc, cfBypassed, cfEnvEnabled, dataSaverActive],
  );
  const src = responsiveHero?.src ?? "";

  if (!activeMovie) {
    if (loading) {
      return <div className="h-[68svh] min-h-[460px] w-full shimmer md:h-[80vh]" />;
    }
    return (
      <section
        aria-label="Catalog update"
        className="relative flex min-h-[58vh] w-full items-center justify-center overflow-hidden bg-background px-4 pb-16 pt-28 sm:min-h-[64vh] md:px-8"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,hsl(var(--primary)/0.16),transparent_60%)]"
        />
        <div className="relative mx-auto flex max-w-xl flex-col items-center text-center">
          <span className="mb-4 flex size-14 items-center justify-center rounded-2xl border border-primary/30 bg-primary/10 text-primary">
            <Film className="size-7" />
          </span>
          <h1 className="font-display text-4xl tracking-wide text-foreground sm:text-6xl">
            New Movies Coming Soon
          </h1>
          <p className="mt-3 max-w-md text-sm text-muted-foreground sm:text-base">
            Our movie and series catalog is being updated with fresh titles. Check back shortly.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Button asChild variant="hero" size="lg">
              <Link to="/sports">Watch Live Sports</Link>
            </Button>
            <Button asChild variant="glass" size="lg">
              <Link to="/plans">View Subscriptions</Link>
            </Button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-roledescription={slides.length > 1 ? "carousel" : undefined}
      aria-label="Featured movies"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
      className="relative flex min-h-[500px] w-full items-end overflow-hidden bg-background sm:min-h-[540px] md:h-[85vh] md:min-h-[560px]"
    >
      {src && (
        <img
          key={activeMovie.id}
          src={src}
          srcSet={responsiveHero?.srcSet}
          sizes={responsiveHero?.sizes}
          alt=""
          loading="eager"
          decoding="sync"
          fetchPriority="high"
          referrerPolicy="no-referrer"
          onError={() => {
            if (src.startsWith("/cdn-cgi/image/") && !cfBypassed) {
              markCloudflareImageResizingFailed();
              setCfBypassed(true);
              return;
            }
            setSrcIdx((idx) => idx + 1);
          }}
          className={`absolute inset-0 size-full object-cover${hasRotated ? " animate-fade-in" : ""}`}
          width={1920}
          height={1088}
        />
      )}
      <div className="pointer-events-none absolute inset-0 bg-hero-x" />
      <div className="pointer-events-none absolute inset-0 bg-hero-y" />
      <button
        type="button"
        aria-label={`Open ${activeMovie.title}`}
        disabled={checkingKey === `movie:${activeMovie.slug}`}
        onPointerEnter={() => {
          rememberMoviePreview(activeMovie);
          if (isAuthenticated) warmMovieStream(activeMovie.id);
        }}
        onTouchStart={() => {
          rememberMoviePreview(activeMovie);
          if (isAuthenticated) warmMovieStream(activeMovie.id);
        }}
        onClick={() => {
          rememberMoviePreview(activeMovie);
          void openWatch({
            kind: "movie",
            movieId: activeMovie.id,
            slug: activeMovie.slug,
            title: activeMovie.title,
          });
        }}
        className="absolute inset-0 z-[1] cursor-pointer bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
      />
      <div className="pointer-events-none relative z-10 mx-auto flex w-full max-w-[1600px] flex-col justify-end px-4 pb-12 pt-24 sm:pb-20 sm:pt-28 md:px-8 md:pb-28">
        <div
          key={activeMovie.id}
          className={`max-w-xl space-y-3 sm:space-y-4${hasRotated ? " animate-fade-up" : ""}`}
        >
          <span className="inline-block rounded bg-primary/90 px-2 py-0.5 text-xs font-bold uppercase tracking-widest text-primary-foreground">
            Featured
          </span>
          <h1 className="break-words text-4xl leading-none sm:text-6xl md:text-7xl lg:text-8xl">
            {activeMovie.title}
          </h1>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground sm:text-sm">
            <span className="flex items-center gap-1 font-semibold text-foreground">
              <Star className="size-3.5 fill-gold text-gold sm:size-4" />{" "}
              {activeMovie.rating.toFixed(1)}
            </span>
            <span>{activeMovie.release_year}</span>
            <span className="rounded border border-border px-1.5">{activeMovie.age_rating}</span>
            {activeMovie.duration_minutes > 0 && (
              <span>{formatDuration(activeMovie.duration_minutes)}</span>
            )}
            {activeMovie.genres.length > 0 && (
              <span className="line-clamp-1">
                {activeMovie.genres.map((g) => g.name).join(" · ")}
              </span>
            )}
          </div>
          <p className="line-clamp-3 text-sm text-foreground/85 sm:line-clamp-4 sm:text-base md:text-lg">
            {activeMovie.description}
          </p>
          <div className="pointer-events-auto flex flex-col gap-2.5 pt-2 sm:flex-row sm:flex-wrap sm:gap-3">
            {(() => {
              const isCheckingThis = checkingKey === `movie:${activeMovie.slug}`;
              return (
                <Button
                  type="button"
                  variant="hero"
                  size="xl"
                  disabled={isCheckingThis}
                  aria-busy={isCheckingThis}
                  className="w-full sm:w-auto"
                  onPointerEnter={() => {
                    rememberMoviePreview(activeMovie);
                    if (isAuthenticated) warmMovieStream(activeMovie.id);
                  }}
                  onPointerDown={() => {
                    rememberMoviePreview(activeMovie);
                    if (isAuthenticated) warmMovieStream(activeMovie.id);
                  }}
                  onFocus={() => {
                    rememberMoviePreview(activeMovie);
                    if (isAuthenticated) warmMovieStream(activeMovie.id);
                  }}
                  onTouchStart={() => {
                    rememberMoviePreview(activeMovie);
                    if (isAuthenticated) warmMovieStream(activeMovie.id);
                  }}
                  onClick={() => {
                    rememberMoviePreview(activeMovie);
                    void openWatch({
                      kind: "movie",
                      movieId: activeMovie.id,
                      slug: activeMovie.slug,
                      title: activeMovie.title,
                    });
                  }}
                >
                  {isCheckingThis ? (
                    <>
                      <Loader2 className="animate-spin" /> Checking…
                    </>
                  ) : (
                    <>
                      <Play className="fill-current" /> Watch Now
                    </>
                  )}
                </Button>
              );
            })()}
            <Button asChild variant="glass" size="xl" className="w-full sm:w-auto">
              <Link
                to="/movie/$slug"
                params={{ slug: activeMovie.slug }}
                onPointerEnter={() => rememberMoviePreview(activeMovie)}
                onPointerDown={() => rememberMoviePreview(activeMovie)}
                onFocus={() => rememberMoviePreview(activeMovie)}
              >
                <Info /> More info
              </Link>
            </Button>
          </div>
        </div>

        {slides.length > 1 && (
          <div className="pointer-events-auto mt-6 flex items-center justify-between gap-4 sm:mt-8">
            <div className="flex items-center gap-2" role="tablist" aria-label="Featured slides">
              {slides.map((slide, idx) => {
                const isActive = idx === safeIndex;
                return (
                  <button
                    key={slide.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-label={`Show featured movie ${idx + 1}: ${slide.title}`}
                    onClick={() => goTo(idx)}
                    className={`h-1.5 rounded-full transition-all duration-300 ${
                      isActive
                        ? "w-8 bg-primary shadow-sm shadow-primary/50"
                        : "w-2.5 bg-foreground/30 hover:bg-foreground/60"
                    }`}
                  />
                );
              })}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label="Previous featured movie"
                onClick={() => goTo(safeIndex - 1)}
                className="flex size-9 items-center justify-center rounded-full border border-border/70 bg-background/80 text-foreground transition-colors hover:border-primary/60 hover:bg-background/95"
              >
                <ChevronLeft className="size-4" />
              </button>
              <button
                type="button"
                aria-label="Next featured movie"
                onClick={() => goTo(safeIndex + 1)}
                className="flex size-9 items-center justify-center rounded-full border border-border/70 bg-background/80 text-foreground transition-colors hover:border-primary/60 hover:bg-background/95"
              >
                <ChevronRight className="size-4" />
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
});
