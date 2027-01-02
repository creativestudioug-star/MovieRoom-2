import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Film, Play, Star } from "lucide-react";
import { rememberMoviePreview, type Movie } from "@/lib/catalog";
import {
  buildImageCandidateUrls,
  buildPosterFallbackUrl,
  buildResponsiveImageProps,
  markCloudflareImageResizingFailed,
} from "@/lib/cdn";
import { formatDuration } from "@/lib/format";
import { useViewportPrefetch } from "@/hooks/use-viewport-prefetch";
import { usePosterTilt } from "@/hooks/use-poster-3d";
import { cn } from "@/lib/utils";
import { useCfImageResizingEnabled } from "./CdnConfigContext";
import { useDataSaver } from "@/lib/data-saver";
import { useWatchProgressForTitle } from "@/hooks/use-watch-history";
import { WatchStatusOverlay } from "./WatchStatusOverlay";

function appendRetryParam(url: string, attempt: number): string {
  if (attempt <= 0) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}_r=${attempt}`;
}

export const MovieCard = memo(function MovieCard({
  movie,
  className,
  priority = false,
}: {
  movie: Movie;
  className?: string;
  priority?: boolean;
}) {
  const imgRef = useRef<HTMLImageElement>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cfEnvEnabled = useCfImageResizingEnabled();
  const { active: dataSaverActive } = useDataSaver();
  const watchStatus = useWatchProgressForTitle({
    contentId: movie.id,
    slug: movie.slug,
    mediaType: "movie",
  });

  const candidates = useMemo(() => {
    const coverProxy = movie.yocinema_id
      ? `/api/yocinema/image?path=${encodeURIComponent(`/api/v1/movies/${movie.yocinema_id}/cover`)}`
      : null;
    const posterFallback = buildPosterFallbackUrl({
      id: movie.id,
      title: movie.title,
      vj: movie.vj_name,
      year: movie.release_year,
      kind: "movie",
    });
    return buildImageCandidateUrls([movie.poster_url, coverProxy, movie.backdrop_url, posterFallback]);
  }, [movie.id, movie.title, movie.vj_name, movie.release_year, movie.poster_url, movie.yocinema_id, movie.backdrop_url]);

  const [sourceIndex, setSourceIndex] = useState(0);
  const [retryCount, setRetryCount] = useState(0);
  const [cfBypassed, setCfBypassed] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);
  const [allFailed, setAllFailed] = useState(candidates.length === 0);

  useEffect(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setSourceIndex(0);
    setRetryCount(0);
    setCfBypassed(false);
    setImgLoaded(false);
    setAllFailed(candidates.length === 0);
  }, [movie.id, movie.poster_url, candidates.length]);

  useEffect(() => {
    return () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, []);

  const baseCandidate = !allFailed && candidates[sourceIndex] ? candidates[sourceIndex]! : null;
  const rawCurrentSrc = baseCandidate
    ? baseCandidate.startsWith("/api/yocinema/image")
      ? appendRetryParam(baseCandidate, retryCount)
      : baseCandidate
    : null;

  const responsiveImg = useMemo(
    () =>
      rawCurrentSrc
        ? buildResponsiveImageProps(rawCurrentSrc, "cover", {
            enabled: cfBypassed ? false : cfEnvEnabled,
            dataSaver: dataSaverActive,
          })
        : null,
    [rawCurrentSrc, cfBypassed, cfEnvEnabled, dataSaverActive],
  );

  const handleError = useCallback(() => {
    // If a Cloudflare /cdn-cgi/image transform failed, immediately fall back to the direct URL
    if (responsiveImg?.src.startsWith("/cdn-cgi/image/") && !cfBypassed) {
      markCloudflareImageResizingFailed();
      setCfBypassed(true);
      return;
    }

    const currentUrl = candidates[sourceIndex];
    const isRetryableUrl =
      Boolean(currentUrl) &&
      !currentUrl!.startsWith("/api/poster") &&
      (currentUrl!.startsWith("/api/yocinema/image") || /^https:\/\//i.test(currentUrl!));

    // Retry transient proxy or external CDN burst failures once with jittered backoff before falling back
    if (isRetryableUrl && retryCount < 1) {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      const delayMs = currentUrl!.startsWith("/api/yocinema/image")
        ? 1100
        : 450 + Math.floor(Math.random() * 450);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        setRetryCount((r) => r + 1);
      }, delayMs);
      return;
    }

    if (sourceIndex + 1 < candidates.length) {
      setSourceIndex((idx) => idx + 1);
      setRetryCount(0);
      return;
    }

    setAllFailed(true);
    setImgLoaded(true);
  }, [candidates, sourceIndex, retryCount, responsiveImg?.src, cfBypassed]);

  const currentSrc = responsiveImg?.src || null;

  const { ref: cardRef, isInView } = useViewportPrefetch<HTMLAnchorElement>({
    priority,
    prefetchMetadata: false,
  });

  useEffect(() => {
    if (!isInView) return;
    const img = imgRef.current;
    if (!img || allFailed) return;
    if (img.complete) {
      if (img.naturalWidth > 0) {
        setImgLoaded(true);
      } else {
        handleError();
      }
    }
  }, [isInView, sourceIndex, retryCount, allFailed, handleError]);

  const tiltHandlers = usePosterTilt<HTMLAnchorElement>();

  return (
    <div className={cn("ms-poster-stage", className)}>
      <Link
        ref={cardRef}
        to="/movie/$slug"
        params={{ slug: movie.slug }}
        draggable={false}
        onPointerEnter={(e) => {
          rememberMoviePreview(movie);
          tiltHandlers.onPointerEnter(e);
        }}
        onPointerMove={tiltHandlers.onPointerMove}
        onPointerLeave={tiltHandlers.onPointerLeave}
        onPointerDown={(e) => {
          rememberMoviePreview(movie);
          tiltHandlers.onPointerDown(e);
        }}
        onPointerUp={tiltHandlers.onPointerUp}
        onPointerCancel={tiltHandlers.onPointerCancel}
        onFocus={() => {
          rememberMoviePreview(movie);
        }}
        className="ms-poster-card group relative block aspect-[2/3] w-full cursor-pointer overflow-hidden rounded-xl bg-muted outline-none ring-primary focus-visible:ring-2"
      >
        {isInView && !imgLoaded && !allFailed && (
          <div aria-hidden className="pointer-events-none absolute inset-0 shimmer" />
        )}
        {isInView && currentSrc ? (
          <img
            key={`${movie.id}-${sourceIndex}-${retryCount}`}
            ref={imgRef}
            src={currentSrc}
            srcSet={responsiveImg?.srcSet}
            sizes={responsiveImg?.sizes}
            alt={movie.title}
            draggable={false}
            loading={priority && !dataSaverActive ? "eager" : "lazy"}
            decoding="async"
            fetchPriority="auto"
            referrerPolicy="no-referrer"
            width={400}
            height={600}
            onLoad={() => setImgLoaded(true)}
            onError={handleError}
            className="ms-poster-media pointer-events-none relative size-full select-none object-cover"
          />
        ) : allFailed || !currentSrc ? (
          <div
            aria-hidden
            className="pointer-events-none flex size-full flex-col items-center justify-center bg-gradient-to-b from-surface to-background text-muted-foreground/50"
          >
            <Film className="size-10" />
          </div>
        ) : (
          <div aria-hidden className="pointer-events-none size-full bg-muted/60" />
        )}
        <div className="pointer-events-none absolute inset-0 bg-card-fade" />
        <div className="pointer-events-none absolute left-1.5 top-1.5 flex items-center gap-1 rounded-md bg-background/85 px-1.5 py-0.5 text-[11px] font-semibold sm:left-2 sm:top-2 sm:text-xs">
          <Star className="size-3 fill-gold text-gold" /> {movie.rating.toFixed(1)}
        </div>
        {movie.vj_name && (
          <div className="pointer-events-none absolute right-1.5 top-1.5 max-w-[55%] truncate rounded-md bg-primary/90 px-1.5 py-0.5 text-[10px] font-bold text-primary-foreground shadow sm:right-2 sm:top-2 sm:text-[11px]">
            VJ {movie.vj_name}
          </div>
        )}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 p-2.5 sm:p-3">
          <h3 className="line-clamp-2 font-display text-lg leading-tight sm:text-xl">{movie.title}</h3>
          <p className="truncate text-[11px] text-muted-foreground sm:text-xs">
            {movie.release_year}
            {movie.country ? ` · ${movie.country}` : ""}
          </p>
          <div className="hidden grid-rows-[0fr] transition-[grid-template-rows] duration-300 group-hover:grid-rows-[1fr] group-focus-visible:grid-rows-[1fr] sm:grid">
            <div className="overflow-hidden">
              <p className="mt-2 line-clamp-2 text-xs text-foreground/80">{movie.description}</p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {movie.genres.map((g) => g.name).join(" · ")} · {formatDuration(movie.duration_minutes)}
              </p>
              <span className="mt-2 inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-xs font-semibold text-primary-foreground">
                <Play className="size-3 fill-current" /> Watch Now
              </span>
            </div>
          </div>
        </div>
        <WatchStatusOverlay
          status={watchStatus.status}
          progressPercent={watchStatus.progressPercent}
        />
      </Link>
    </div>
  );
});

export function MovieCardSkeleton() {
  return <div className="aspect-[2/3] w-full rounded-xl shimmer" />;
}
