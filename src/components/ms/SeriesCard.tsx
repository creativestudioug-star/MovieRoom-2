import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Film, Play, Star, Tv } from "lucide-react";
import { rememberSeriesPreview, type SeriesCardItem } from "@/lib/catalog";
import {
  buildImageCandidateUrls,
  buildPosterFallbackUrl,
  buildResponsiveImageProps,
  markCloudflareImageResizingFailed,
} from "@/lib/cdn";
import { useViewportPrefetch } from "@/hooks/use-viewport-prefetch";
import { usePosterTilt } from "@/hooks/use-poster-3d";
import { cn } from "@/lib/utils";
import { useCfImageResizingEnabled } from "./CdnConfigContext";
import { useDataSaver } from "@/lib/data-saver";
import { useWatchProgressForTitle } from "@/hooks/use-watch-history";
import { WatchStatusOverlay } from "./WatchStatusOverlay";

export const SeriesCard = memo(function SeriesCard({
  series,
  className,
  priority = false,
}: {
  series: SeriesCardItem;
  className?: string;
  priority?: boolean;
}) {
  const candidates = useMemo(() => {
    const coverProxy = series.yocinema_id
      ? `/api/yocinema/image?path=${encodeURIComponent(`/api/v1/movies/${series.yocinema_id}/cover`)}`
      : null;
    const posterFallback = buildPosterFallbackUrl({
      id: series.id,
      title: series.title,
      vj: series.vj_name,
      year: series.release_year,
      kind: "series",
    });
    return buildImageCandidateUrls([series.poster_url, coverProxy, series.backdrop_url, posterFallback]);
  }, [series.id, series.title, series.vj_name, series.release_year, series.poster_url, series.yocinema_id, series.backdrop_url]);

  const imgRef = useRef<HTMLImageElement>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cfEnvEnabled = useCfImageResizingEnabled();
  const { active: dataSaverActive } = useDataSaver();
  const watchStatus = useWatchProgressForTitle({
    seriesSlug: series.slug,
    seriesKey: `series:${series.slug}`,
    mediaType: "series",
  });
  const [idx, setIdx] = useState(0);
  const [retryCount, setRetryCount] = useState(0);
  const [cfBypassed, setCfBypassed] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);

  useEffect(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setIdx(0);
    setRetryCount(0);
    setCfBypassed(false);
    setImgLoaded(false);
  }, [series.id, series.poster_url]);

  useEffect(() => {
    return () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, []);

  const rawSrc = candidates[idx] ?? null;
  const responsiveImg = useMemo(
    () =>
      rawSrc
        ? buildResponsiveImageProps(rawSrc, "cover", {
            enabled: cfBypassed ? false : cfEnvEnabled,
            dataSaver: dataSaverActive,
          })
        : null,
    [rawSrc, cfBypassed, cfEnvEnabled, dataSaverActive],
  );
  const src = responsiveImg?.src || null;

  const handleImgError = useCallback(() => {
    if (responsiveImg?.src.startsWith("/cdn-cgi/image/") && !cfBypassed) {
      markCloudflareImageResizingFailed();
      setCfBypassed(true);
      return;
    }
    const currentUrl = candidates[idx];
    const isRetryable =
      Boolean(currentUrl) &&
      !currentUrl!.startsWith("/api/poster") &&
      (currentUrl!.startsWith("/api/yocinema/image") || /^https:\/\//i.test(currentUrl!));
    if (isRetryable && retryCount < 1) {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        setRetryCount((r) => r + 1);
      }, 450 + Math.floor(Math.random() * 450));
      return;
    }
    setRetryCount(0);
    setIdx((n) => n + 1);
  }, [candidates, idx, retryCount, responsiveImg?.src, cfBypassed]);

  const { ref: cardRef, isInView } = useViewportPrefetch<HTMLAnchorElement>({
    priority,
    prefetchMetadata: false,
  });

  useEffect(() => {
    if (!isInView) return;
    const img = imgRef.current;
    if (!img || !src) return;
    if (img.complete) {
      if (img.naturalWidth > 0) {
        setImgLoaded(true);
      } else {
        handleImgError();
      }
    }
  }, [isInView, src, handleImgError]);

  const tiltHandlers = usePosterTilt<HTMLAnchorElement>();

  return (
    <div className={cn("ms-poster-stage", className)}>
      <Link
        ref={cardRef}
        to="/series/$slug"
        params={{ slug: series.slug }}
        draggable={false}
        onPointerEnter={(e) => {
          rememberSeriesPreview(series);
          tiltHandlers.onPointerEnter(e);
        }}
        onPointerMove={tiltHandlers.onPointerMove}
        onPointerLeave={tiltHandlers.onPointerLeave}
        onPointerDown={(e) => {
          rememberSeriesPreview(series);
          tiltHandlers.onPointerDown(e);
        }}
        onPointerUp={tiltHandlers.onPointerUp}
        onPointerCancel={tiltHandlers.onPointerCancel}
        onFocus={() => rememberSeriesPreview(series)}
        className="ms-poster-card group relative block aspect-[2/3] w-full cursor-pointer overflow-hidden rounded-xl bg-muted outline-none ring-primary focus-visible:ring-2"
      >
        {isInView && !imgLoaded && src && (
          <div aria-hidden className="pointer-events-none absolute inset-0 shimmer" />
        )}
        {isInView && src ? (
          <img
            key={`${series.id}-${idx}-${retryCount}`}
            ref={imgRef}
            src={src}
            srcSet={responsiveImg?.srcSet}
            sizes={responsiveImg?.sizes}
            alt={series.title}
            draggable={false}
            loading={priority && !dataSaverActive ? "eager" : "lazy"}
            decoding="async"
            fetchPriority="auto"
            referrerPolicy="no-referrer"
            width={400}
            height={600}
            onLoad={() => setImgLoaded(true)}
            onError={handleImgError}
            className="ms-poster-media pointer-events-none relative size-full select-none object-cover"
          />
        ) : !src ? (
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
        <div className="pointer-events-none absolute left-1.5 top-1.5 flex items-center gap-1 rounded-md bg-background/85 px-1.5 py-0.5 text-[10px] font-semibold sm:left-2 sm:top-2 sm:text-xs">
          <Tv className="size-3 text-primary" />
          <span>Series</span>
        </div>
        {series.vj_name && (
          <div className="pointer-events-none absolute right-1.5 top-1.5 max-w-[52%] truncate rounded-md bg-primary/90 px-1.5 py-0.5 text-[10px] font-bold text-primary-foreground shadow sm:right-2 sm:top-2 sm:text-[11px]">
            VJ {series.vj_name}
          </div>
        )}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 p-2.5 sm:p-3">
          <h3 className="line-clamp-2 font-display text-lg leading-tight sm:text-xl">
            {series.title}
          </h3>
          <p className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-muted-foreground sm:text-xs">
            <Star className="size-3 shrink-0 fill-gold text-gold" />
            <span className="truncate">
              {Number(series.rating).toFixed(1)} · {series.release_year}
              {series.episode_count > 0 ? ` · ${series.episode_count} eps` : ""}
            </span>
          </p>
          <div className="hidden grid-rows-[0fr] transition-[grid-template-rows] duration-300 group-hover:grid-rows-[1fr] group-focus-visible:grid-rows-[1fr] sm:grid">
            <div className="overflow-hidden">
              {series.description && (
                <p className="mt-2 line-clamp-2 text-xs text-foreground/80">{series.description}</p>
              )}
              {series.genres.length > 0 && (
                <p className="mt-1 truncate text-[11px] text-muted-foreground">
                  {series.genres.map((g) => g.name).join(" · ")}
                </p>
              )}
              <span className="mt-2 inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-xs font-semibold text-primary-foreground">
                <Play className="size-3 fill-current" /> Watch Series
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
