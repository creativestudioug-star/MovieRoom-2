import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Film, Play, Star, Tv } from "lucide-react";
import { usePosterTilt } from "@/hooks/use-poster-3d";
import type { TitleProgressState } from "@/lib/watch-history";
import { cn } from "@/lib/utils";
import { WatchStatusOverlay } from "./WatchStatusOverlay";

/**
 * Shared poster grid classes matching SoftWatch's MovieBrowser catalog grid
 * so SoftWatch, Axis/Originals, Nollywood, and Munowatch
 * all render identical poster dimensions, spacing, and responsive column counts.
 */
export const POSTER_GRID_CLASS =
  "grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6";

/**
 * Shared horizontal carousel item width matching SoftWatch's MovieRow.
 */
export const POSTER_RAIL_ITEM_CLASS = "w-[136px] shrink-0 snap-start sm:w-44 md:w-48";

export interface UnifiedPosterCardProps {
  title: string;
  mediaType?: "movie" | "tv" | undefined;
  posterUrl?: string | null | undefined;
  fallbackPosterUrl?: string | null | undefined;
  rating?: number | null | undefined;
  year?: string | number | null | undefined;
  metaText?: string | null | undefined;
  topRightBadge?: string | null | undefined;
  topLeftOverride?: string | null | undefined;
  description?: string | null | undefined;
  secondaryMeta?: string | null | undefined;
  ctaLabel?: string | undefined;
  isActive?: boolean | undefined;
  priority?: boolean | undefined;
  watchStatus?: Pick<TitleProgressState, "status" | "progressPercent"> | undefined;
  className?: string | undefined;
  onImageError?: (() => void) | undefined;
  /** Renders the interactive root element (Link or button). */
  onClick?: (() => void) | undefined;
  renderWrapper?:
    | ((props: {
        className: string;
        tiltHandlers: ReturnType<typeof usePosterTilt<HTMLElement>>;
        children: ReactNode;
        "data-poster-active"?: "true" | undefined;
      }) => ReactNode)
    | undefined;
}

/**
 * Shared SoftWatch-identical Movie/TV poster card with global 3D Perspective,
 * Parallax artwork depth, specular cinema sheen, and smooth hover/touch response.
 *
 * Matches MovieCard / SeriesCard dimensions (`aspect-[2/3]`, `rounded-xl`),
 * overlays (`bg-card-fade`), typography (`font-display text-lg sm:text-xl`),
 * badge placement, and desktop hover reveal drawer 1-to-1.
 */
export const UnifiedPosterCard = memo(function UnifiedPosterCard({
  title,
  mediaType = "movie",
  posterUrl,
  fallbackPosterUrl,
  rating,
  year,
  metaText,
  topRightBadge,
  topLeftOverride,
  description,
  secondaryMeta,
  ctaLabel,
  isActive = false,
  priority = false,
  watchStatus,
  className,
  onImageError,
  onClick,
  renderWrapper,
}: UnifiedPosterCardProps) {
  const [imgLoaded, setImgLoaded] = useState(false);
  const [useFallback, setUseFallback] = useState(false);
  const [imgBroken, setImgBroken] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const tiltHandlers = usePosterTilt<HTMLElement>();

  const activeSrc = useFallback ? fallbackPosterUrl ?? null : posterUrl ?? fallbackPosterUrl ?? null;

  useEffect(() => {
    setImgLoaded(false);
    setUseFallback(false);
    setImgBroken(false);
  }, [posterUrl, fallbackPosterUrl]);

  useEffect(() => {
    const img = imgRef.current;
    if (!img || !activeSrc || imgBroken) return;
    if (img.complete) {
      if (img.naturalWidth > 0) {
        setImgLoaded(true);
      } else if (!useFallback && fallbackPosterUrl && fallbackPosterUrl !== activeSrc) {
        setUseFallback(true);
      } else {
        setImgBroken(true);
        onImageError?.();
      }
    }
  }, [activeSrc, imgBroken, useFallback, fallbackPosterUrl, onImageError]);

  const showImage = Boolean(activeSrc && !imgBroken);
  const numericRating = typeof rating === "number" && Number.isFinite(rating) && rating > 0 ? rating : null;
  const isTv = mediaType === "tv";

  const cardClassName = cn(
    "ms-poster-card group relative block aspect-[2/3] w-full cursor-pointer overflow-hidden rounded-xl bg-muted text-left outline-none ring-primary focus-visible:ring-2",
    isActive && "ring-2 ring-primary",
    className,
  );

  const content = (
    <>
      {showImage && !imgLoaded && (
        <div aria-hidden className="pointer-events-none absolute inset-0 shimmer" />
      )}
      {showImage ? (
        <img
          ref={imgRef}
          src={activeSrc ?? ""}
          alt={title}
          draggable={false}
          loading={priority ? "eager" : "lazy"}
          decoding="async"
          fetchPriority={priority ? "high" : "auto"}
          referrerPolicy="no-referrer"
          width={400}
          height={600}
          onLoad={() => setImgLoaded(true)}
          onError={() => {
            if (!useFallback && fallbackPosterUrl && fallbackPosterUrl !== activeSrc) {
              setUseFallback(true);
              return;
            }
            setImgBroken(true);
            setImgLoaded(true);
            onImageError?.();
          }}
          className="ms-poster-media pointer-events-none relative size-full select-none object-cover"
        />
      ) : (
        <div
          aria-hidden
          className="pointer-events-none flex size-full flex-col items-center justify-center bg-gradient-to-b from-surface to-background text-muted-foreground/50"
        >
          {isTv ? <Tv className="size-10" /> : <Film className="size-10" />}
        </div>
      )}

      {/* Bottom contrast gradient scrim */}
      <div className="pointer-events-none absolute inset-0 bg-card-fade" />

      {/* Top-left badge: Rating for Movies (matching MovieCard), Series/Episode label for TV (matching SeriesCard) */}
      {topLeftOverride ? (
        <div className="pointer-events-none absolute left-1.5 top-1.5 flex items-center gap-1 rounded-md bg-background/85 px-1.5 py-0.5 text-[10px] font-semibold text-foreground sm:left-2 sm:top-2 sm:text-xs">
          {isTv ? <Tv className="size-3 text-primary" /> : <Film className="size-3 text-primary" />}
          <span>{topLeftOverride}</span>
        </div>
      ) : isTv ? (
        <div className="pointer-events-none absolute left-1.5 top-1.5 flex items-center gap-1 rounded-md bg-background/85 px-1.5 py-0.5 text-[10px] font-semibold text-foreground sm:left-2 sm:top-2 sm:text-xs">
          <Tv className="size-3 text-primary" />
          <span>Series</span>
        </div>
      ) : numericRating ? (
        <div className="pointer-events-none absolute left-1.5 top-1.5 flex items-center gap-1 rounded-md bg-background/85 px-1.5 py-0.5 text-[11px] font-semibold text-foreground sm:left-2 sm:top-2 sm:text-xs">
          <Star className="size-3 fill-gold text-gold" /> {numericRating.toFixed(1)}
        </div>
      ) : null}

      {/* Top-right badge (Active playing state, VJ tag, quality, or custom label) */}
      {(isActive || topRightBadge) && (
        <div className="pointer-events-none absolute right-1.5 top-1.5 max-w-[55%] truncate rounded-md bg-primary/90 px-1.5 py-0.5 text-[10px] font-bold text-primary-foreground shadow sm:right-2 sm:top-2 sm:text-[11px]">
          {isActive ? "Playing" : topRightBadge}
        </div>
      )}

      {/* Bottom title, metadata & smooth desktop hover reveal drawer (exact SoftWatch anatomy) */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 p-2.5 sm:p-3">
        <h3 className="line-clamp-2 font-display text-lg leading-tight text-foreground sm:text-xl">
          {title}
        </h3>
        {isTv ? (
          <p className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-muted-foreground sm:text-xs">
            {numericRating ? (
              <>
                <Star className="size-3 shrink-0 fill-gold text-gold" />
                <span className="truncate">
                  {numericRating.toFixed(1)}
                  {year ? ` · ${year}` : ""}
                  {metaText ? ` · ${metaText}` : ""}
                </span>
              </>
            ) : (
              <span className="truncate">
                {[year ? String(year) : null, metaText].filter(Boolean).join(" · ") || "TV Series"}
              </span>
            )}
          </p>
        ) : (
          <p className="truncate text-[11px] text-muted-foreground sm:text-xs">
            {[year ? String(year) : null, metaText].filter(Boolean).join(" · ") || "Movie"}
          </p>
        )}

        <div className="hidden grid-rows-[0fr] transition-[grid-template-rows] duration-300 group-hover:grid-rows-[1fr] group-focus-visible:grid-rows-[1fr] sm:grid">
          <div className="overflow-hidden">
            {description && (
              <p className="mt-2 line-clamp-2 text-xs text-foreground/80">{description}</p>
            )}
            {secondaryMeta && (
              <p className="mt-1 truncate text-[11px] text-muted-foreground">{secondaryMeta}</p>
            )}
            <span className="mt-2 inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-xs font-semibold text-primary-foreground">
              <Play className="size-3 fill-current" />
              {isActive ? "Now Playing" : ctaLabel ?? (isTv ? "Watch Series" : "Watch Now")}
            </span>
          </div>
        </div>
      </div>
      {watchStatus && (
        <WatchStatusOverlay
          status={watchStatus.status}
          progressPercent={watchStatus.progressPercent}
        />
      )}
    </>
  );

  return (
    <div
      className="ms-poster-stage"
      data-poster-active={isActive ? "true" : undefined}
    >
      {renderWrapper ? (
        renderWrapper({
          className: cardClassName,
          tiltHandlers,
          children: content,
          "data-poster-active": isActive ? "true" : undefined,
        })
      ) : (
        <button
          type="button"
          draggable={false}
          onClick={onClick}
          data-poster-active={isActive ? "true" : undefined}
          {...tiltHandlers}
          className={cardClassName}
        >
          {content}
        </button>
      )}
    </div>
  );
});

/**
 * Interactive 3D perspective & tilt showcase wrapper for detail-page hero posters
 * (e.g., /movie/$slug, /title/$detailPath) and media category tiles.
 */
export function Poster3DShowcase({
  children,
  className,
  cardClassName,
  maxRotateX = 5.5,
  maxRotateY = 7,
  maxParallax = 4,
  renderCard,
}: {
  children: ReactNode;
  className?: string | undefined;
  cardClassName?: string | undefined;
  maxRotateX?: number | undefined;
  maxRotateY?: number | undefined;
  maxParallax?: number | undefined;
  /** Optional custom root card renderer (e.g. semantic button or Link) to make the entire poster interactive. */
  renderCard?:
    | ((props: {
        className: string;
        tiltHandlers: ReturnType<typeof usePosterTilt<HTMLElement>>;
        children: ReactNode;
      }) => ReactNode)
    | undefined;
}) {
  const tiltHandlers = usePosterTilt<HTMLElement>({
    maxRotateX,
    maxRotateY,
    maxParallax,
  });

  const resolvedCardClassName = cn(
    "ms-poster-card group relative block overflow-hidden rounded-xl bg-muted",
    cardClassName,
  );
  const inner = (
    <>
      {children}
      <div aria-hidden className="ms-poster-sheen pointer-events-none absolute inset-0" />
    </>
  );

  return (
    <div className={cn("ms-poster-stage", className)}>
      {renderCard ? (
        renderCard({
          className: resolvedCardClassName,
          tiltHandlers,
          children: inner,
        })
      ) : (
        <div {...tiltHandlers} className={resolvedCardClassName}>
          {inner}
        </div>
      )}
    </div>
  );
}

export function PosterCardSkeleton() {
  return <div className="aspect-[2/3] w-full rounded-xl shimmer" />;
}
