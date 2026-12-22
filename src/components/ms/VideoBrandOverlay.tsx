import { useEffect, useState, type RefObject } from "react";

const VIDEO_BRAND_LOGO_SRC =
  "/assets/aistudio/MovieStream_Watch_Stream_Enjoy_Logo_cadd16dd.png";

type RenderedVideoRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

/**
 * Computes the exact active picture rectangle of an `object-contain` `<video>` element
 * inside its layout box, accounting for letterbox/pillarbox bars across all aspect ratios
 * (e.g. 2.39:1 cinemascope, 16:9 widescreen, 4:3) and screen orientations.
 */
function computeRenderedVideoRect(
  containerWidth: number,
  containerHeight: number,
  videoWidth: number,
  videoHeight: number,
): RenderedVideoRect | null {
  if (
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    containerWidth <= 0 ||
    containerHeight <= 0
  ) {
    return null;
  }

  const natW = videoWidth > 0 ? videoWidth : 16;
  const natH = videoHeight > 0 ? videoHeight : 9;
  const containerAspect = containerWidth / containerHeight;
  const videoAspect = natW / natH;

  let width: number;
  let height: number;
  if (videoAspect > containerAspect) {
    width = containerWidth;
    height = containerWidth / videoAspect;
  } else {
    height = containerHeight;
    width = containerHeight * videoAspect;
  }

  return {
    left: (containerWidth - width) / 2,
    top: (containerHeight - height) / 2,
    width,
    height,
  };
}

/**
 * Computes the top-right badge geometry anchored directly to the rendered video picture so the
 * MovieStream logo cleanly covers the burned-in MunoWatch watermark across 2.39:1, 16:9, and 4:3
 * videos on desktop, mobile portrait/landscape, fullscreen, and mini-player views.
 */
function computeWatermarkCoverBox(
  rect: RenderedVideoRect,
  compact = false,
): { left: number; top: number; width: number; height: number } {
  const minW = compact ? 42 : 56;
  const minH = compact ? 14 : 18;
  const width = Math.max(minW, rect.width * 0.175);
  const height = Math.max(minH, Math.max(width / 3.05, rect.height * 0.058));
  const rightEdge = rect.left + rect.width - rect.width * 0.002;
  const left = Math.max(rect.left, rightEdge - width);
  const centerY = rect.top + rect.height * 0.086;
  const top = Math.max(rect.top + rect.height * 0.012, centerY - height / 2);

  return { left, top, width, height };
}

type VideoBrandOverlayProps = {
  videoRef: RefObject<HTMLVideoElement | null>;
  compact?: boolean;
};

export function VideoBrandOverlay({ videoRef, compact = false }: VideoBrandOverlayProps) {
  const [box, setBox] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;

    const update = () => {
      const target = videoRef.current;
      if (!target) return;
      const cw = target.clientWidth || target.getBoundingClientRect().width;
      const ch = target.clientHeight || target.getBoundingClientRect().height;
      const rect = computeRenderedVideoRect(cw, ch, target.videoWidth, target.videoHeight);
      if (!rect) {
        setBox(null);
        return;
      }
      const next = computeWatermarkCoverBox(rect, compact);
      setBox((prev) => {
        if (
          prev &&
          Math.abs(prev.left - next.left) < 0.5 &&
          Math.abs(prev.top - next.top) < 0.5 &&
          Math.abs(prev.width - next.width) < 0.5 &&
          Math.abs(prev.height - next.height) < 0.5
        ) {
          return prev;
        }
        return next;
      });
    };

    update();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(update);
      ro.observe(el);
    }

    el.addEventListener("loadedmetadata", update);
    el.addEventListener("loadeddata", update);
    el.addEventListener("resize", update);
    window.addEventListener("resize", update);
    document.addEventListener("fullscreenchange", update);

    return () => {
      ro?.disconnect();
      el.removeEventListener("loadedmetadata", update);
      el.removeEventListener("loadeddata", update);
      el.removeEventListener("resize", update);
      window.removeEventListener("resize", update);
      document.removeEventListener("fullscreenchange", update);
    };
  }, [videoRef, compact]);

  if (!box) return null;

  return (
    <div
      data-testid="video-brand-overlay"
      aria-hidden="true"
      style={{
        left: `${box.left}px`,
        top: `${box.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      }}
      className="pointer-events-none absolute z-[5] flex items-center justify-center overflow-hidden rounded-[3px] bg-white px-1 py-0.5 shadow-[0_2px_10px_rgba(0,0,0,0.45)] ring-1 ring-black/15 select-none sm:rounded-md sm:px-1.5 sm:py-0.5"
    >
      <img
        src={VIDEO_BRAND_LOGO_SRC}
        alt=""
        loading="eager"
        draggable={false}
        decoding="async"
        className="block h-full w-full object-contain"
      />
    </div>
  );
}
