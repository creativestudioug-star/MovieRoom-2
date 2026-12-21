import { useCallback, useMemo, type PointerEvent, type RefObject } from "react";

export interface PosterTiltOptions {
  /** Max vertical tilt in degrees (kept for API compatibility). */
  maxRotateX?: number | undefined;
  /** Max horizontal tilt in degrees (kept for API compatibility). */
  maxRotateY?: number | undefined;
  /** Max counter-direction inner artwork parallax shift in pixels (kept for API compatibility). */
  maxParallax?: number | undefined;
  /** Disable interactive feedback. */
  disabled?: boolean | undefined;
}

export interface PosterTiltHandlers<T extends HTMLElement = HTMLElement> {
  onPointerEnter: (e: PointerEvent<T>) => void;
  onPointerMove: (e: PointerEvent<T>) => void;
  onPointerLeave: (e: PointerEvent<T>) => void;
  onPointerDown: (e: PointerEvent<T>) => void;
  onPointerUp: (e: PointerEvent<T>) => void;
  onPointerCancel: (e: PointerEvent<T>) => void;
}

const NOOP_HANDLER = () => {};

/**
 * Ultra-lightweight poster interaction hook.
 * Uses pure CSS transitions on desktop hover (zero pointermove rAF / getBoundingClientRect work)
 * and lightweight `data-touch-pressed` feedback on mobile touch devices.
 */
export function usePosterTilt<T extends HTMLElement = HTMLElement>(
  options?: PosterTiltOptions,
): PosterTiltHandlers<T> {
  const disabled = options?.disabled ?? false;

  const onPointerDown = useCallback(
    (e: PointerEvent<T>) => {
      if (disabled) return;
      if (e.pointerType === "touch") {
        e.currentTarget.dataset.touchPressed = "true";
      }
    },
    [disabled],
  );

  const onPointerUp = useCallback((e: PointerEvent<T>) => {
    delete e.currentTarget.dataset.touchPressed;
  }, []);

  const onPointerCancel = useCallback((e: PointerEvent<T>) => {
    delete e.currentTarget.dataset.touchPressed;
  }, []);

  const onPointerLeave = useCallback((e: PointerEvent<T>) => {
    delete e.currentTarget.dataset.touchPressed;
  }, []);

  return useMemo(
    () => ({
      onPointerEnter: NOOP_HANDLER,
      onPointerMove: NOOP_HANDLER,
      onPointerLeave,
      onPointerDown,
      onPointerUp,
      onPointerCancel,
    }),
    [onPointerLeave, onPointerDown, onPointerUp, onPointerCancel],
  );
}

export interface CoverflowCarouselOptions {
  enabled?: boolean | undefined;
  maxAngle?: number | undefined;
  minScale?: number | undefined;
  maxDepth?: number | undefined;
  minOpacity?: number | undefined;
}

/**
 * Lightweight no-op carousel hook (kept for API compatibility).
 * Native CSS horizontal scroll snapping handles carousels at 60fps with zero JS layout reads.
 */
export function useCoverflowCarousel(
  _scrollerRef: RefObject<HTMLElement | null>,
  _itemCount: number,
  _options?: CoverflowCarouselOptions,
): void {
  // Intentionally empty: avoid per-scroll DOM layout reads and inline style writes across rows.
}
