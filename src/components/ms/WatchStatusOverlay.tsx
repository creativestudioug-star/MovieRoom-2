import { Check } from "lucide-react";
import type { TitleProgressState } from "@/lib/watch-history";
import { cn } from "@/lib/utils";

/**
 * Shared watch-status overlay rendered across every title card in the app
 * (home rows, browse, categories, search results, search suggestions, related titles, watchlist).
 * - Unfinished (`status === "in_progress"`): thin progress bar along the bottom edge.
 * - Finished (`status === "watched"`): clear Watched badge with a check mark.
 */
export function WatchStatusOverlay({
  status,
  progressPercent,
  compact = false,
  className,
}: {
  status: TitleProgressState["status"];
  progressPercent: number;
  compact?: boolean;
  className?: string;
}) {
  if (status === "none") return null;

  if (status === "watched") {
    return (
      <span
        data-testid="watched-badge"
        aria-label="Watched"
        className={cn(
          "pointer-events-none inline-flex items-center gap-1 rounded-md bg-primary/95 font-semibold text-primary-foreground shadow-sm",
          compact
            ? "px-1.5 py-0.5 text-[10px]"
            : "absolute bottom-2 right-2 z-10 px-1.5 py-0.5 text-[10px] sm:bottom-2.5 sm:right-2.5 sm:text-[11px]",
          className,
        )}
      >
        <Check className={compact ? "size-2.5 stroke-[3]" : "size-3 stroke-[3]"} />
        <span>Watched</span>
      </span>
    );
  }

  const pct = Math.max(4, Math.min(99, Math.round(progressPercent)));
  if (compact) {
    return (
      <span
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${pct}% watched`}
        className={cn("pointer-events-none block h-0.5 w-full overflow-hidden rounded-full bg-white/25", className)}
      >
        <span className="block h-full bg-primary" style={{ width: `${pct}%` }} />
      </span>
    );
  }

  return (
    <div
      role="progressbar"
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={`${pct}% watched`}
      data-testid="card-progress-bar"
      className={cn(
        "pointer-events-none absolute inset-x-0 bottom-0 z-10 h-1 bg-white/25",
        className,
      )}
    >
      <div
        className="h-full bg-primary transition-[width] duration-300"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}
