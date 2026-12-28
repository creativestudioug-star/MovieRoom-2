import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Check, Crown, Download, Loader2, Lock } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useAuth, useSubscription } from "@/hooks/use-auth";
import { triggerBrowserSave } from "@/lib/download-manager";
import { isSubscriptionActive } from "@/lib/subscription-rules";
import { getDownload, getViewingAccessStatus } from "@/lib/stream.functions";
import { cn } from "@/lib/utils";

function formatFileSize(bytes: number | null | undefined): string | null {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

/** True when the signed-in user currently has premium (cancelled subs count until expiry). */
export function usePremium() {
  const { user, isAdmin } = useAuth();
  const { data: sub } = useSubscription();
  const fetchAccess = useServerFn(getViewingAccessStatus);
  const { data: serverAccess } = useQuery({
    queryKey: ["viewing-access", user?.id],
    enabled: !!user,
    staleTime: 30_000,
    retry: false,
    queryFn: () => fetchAccess(),
  });

  if (!user) return false;
  if (serverAccess) return serverAccess.hasUnlimitedAccess;
  return isAdmin || isSubscriptionActive(sub?.expires_at);
}

export function PremiumCrown({ className }: { className?: string }) {
  return (
    <span title="Premium member" aria-label="Premium member" className={cn("inline-flex items-center text-warning", className)}>
      <Crown className="size-[1em] fill-current" />
    </span>
  );
}

type DownloadButtonTarget = { movieId: string } | { episodeId: string };

type DownloadButtonProps = DownloadButtonTarget & {
  compact?: boolean;
  className?: string;
};

export function DownloadButton(props: DownloadButtonProps) {
  const { user } = useAuth();
  const premium = usePremium();
  const fetchDl = useServerFn(getDownload);
  const [status, setStatus] = useState<"idle" | "preparing" | "started">("idle");
  const resetTimerRef = useRef<number | null>(null);
  const { compact = false, className } = props;

  const movieId = "movieId" in props ? props.movieId : null;
  const episodeId = "episodeId" in props ? props.episodeId : null;

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  if (!user || !premium) {
    if (compact) {
      return (
        <Button
          asChild
          variant="glass"
          size="icon"
          title="Subscribe to download"
          aria-label="Download requires premium"
          className={cn("size-10 shrink-0 rounded-full", className)}
          onClick={(e: MouseEvent) => e.stopPropagation()}
        >
          <Link to="/plans">
            <Lock className="size-4" />
          </Link>
        </Button>
      );
    }
    return (
      <Button asChild variant="glass" size="xl" title="Downloads are for premium members" className={className}>
        <Link to="/plans">
          <Lock /> Download · Premium
        </Link>
      </Button>
    );
  }

  async function handleClick(e: MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (status === "preparing") return;

    setStatus("preparing");
    try {
      const payload = movieId !== null ? { movieId } : { episodeId: episodeId ?? "" };
      const r = await fetchDl({ data: payload });

      if (!r.ok) {
        if (r.reason === "premium-required") {
          toast.error("Downloads require an active premium subscription.");
        } else if (r.reason === "source-unavailable") {
          toast.error(r.message || "This title's video file is currently unavailable for download.");
        } else {
          toast.error("This title isn't available to download yet.");
        }
        setStatus("idle");
        return;
      }

      // Hand off directly to the browser/device native download manager so the file saves
      // straight to Device Files / Downloads with OS progress & background support.
      triggerBrowserSave(r.url, r.filename);

      const sizeLabel = formatFileSize(r.sizeBytes);
      toast.success(
        sizeLabel
          ? `Saving to device files — ${r.filename} (${sizeLabel})`
          : `Saving to device files — ${r.filename}`,
      );

      setStatus("started");
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        setStatus("idle");
      }, 3000);
    } catch {
      toast.error("Couldn't start the download. Check your connection and try again.");
      setStatus("idle");
    }
  }

  if (compact) {
    const label =
      status === "preparing"
        ? "Preparing download"
        : status === "started"
          ? "Download started"
          : "Download to device";

    return (
      <Button
        type="button"
        variant="glass"
        size="icon"
        disabled={status === "preparing"}
        onClick={handleClick}
        aria-label={label}
        title={label}
        className={cn("size-10 shrink-0 rounded-full", className)}
      >
        {status === "preparing" ? (
          <Loader2 className="size-4 animate-spin" />
        ) : status === "started" ? (
          <Check className="size-4 text-success" />
        ) : (
          <Download className="size-4" />
        )}
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant="glass"
      size="xl"
      disabled={status === "preparing"}
      onClick={handleClick}
      className={className}
    >
      {status === "preparing" ? (
        <>
          <Loader2 className="size-4 animate-spin" /> Preparing download...
        </>
      ) : status === "started" ? (
        <>
          <Check className="size-4 text-success" /> Saving to device...
        </>
      ) : (
        <>
          <Download /> Download
        </>
      )}
    </Button>
  );
}

type AxisDownloadButtonProps = {
  detailPath: string;
  type: "movie" | "tv";
  title: string;
  season?: number | undefined;
  episode?: number | undefined;
  compact?: boolean;
  className?: string;
};

function buildAxisDownloadFilename(
  title: string,
  type: "movie" | "tv",
  season?: number,
  episode?: number,
  resolution?: number,
): string {
  const safe =
    title
      .replace(/[^a-zA-Z0-9\s._-]/g, "")
      .trim()
      .replace(/\s+/g, "_")
      .slice(0, 72) || "MovieStream";
  const epTag = type === "tv" && season && episode ? `_S${season}E${episode}` : "";
  const resTag = resolution && resolution > 0 ? `_${resolution}P` : "";
  return `${safe}${epTag}${resTag}.mp4`;
}

export function AxisDownloadButton({
  detailPath,
  type,
  title,
  season,
  episode,
  compact = true,
  className,
}: AxisDownloadButtonProps) {
  const { user } = useAuth();
  const premium = usePremium();
  const [status, setStatus] = useState<"idle" | "preparing" | "started">("idle");
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  if (!user || !premium) {
    if (compact) {
      return (
        <Button
          asChild
          variant="glass"
          size="icon"
          title="Subscribe to download"
          aria-label={`Download ${title}${type === "tv" && episode ? ` episode ${episode}` : ""} requires premium`}
          className={cn("size-8 shrink-0 rounded-full sm:size-9", className)}
          onClick={(e: MouseEvent) => e.stopPropagation()}
        >
          <Link to="/plans">
            <Lock className="size-3.5" />
          </Link>
        </Button>
      );
    }
    return (
      <Button asChild variant="glass" size="lg" title="Downloads are for premium members" className={className}>
        <Link to="/plans">
          <Lock className="size-4" /> Download · Premium
        </Link>
      </Button>
    );
  }

  async function handleClick(e: MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (status === "preparing") return;

    setStatus("preparing");
    try {
      const { getAxisPlaybackStreamFn } = await import("@/lib/yocinema-axis.functions");
      const res = await getAxisPlaybackStreamFn({
        data: {
          detailPath,
          type,
          ...(type === "tv" ? { season: season ?? 1, episode: episode ?? 1 } : {}),
          forceRefresh: false,
        },
      });

      if (!res.ok) {
        if (res.reason === "promo-expired" || res.reason === "preview-used") {
          toast.error("Downloads require an active premium subscription.");
        } else {
          toast.error(res.message || "This episode isn't available to download right now.");
        }
        setStatus("idle");
        return;
      }

      if (!res.isPremium) {
        toast.error("Downloads require an active premium subscription.");
        setStatus("idle");
        return;
      }

      const bestQuality = res.qualities.find((q) => Boolean(q.downloadUrl));
      if (!bestQuality?.downloadUrl) {
        toast.error("This episode isn't available as a downloadable file yet.");
        setStatus("idle");
        return;
      }

      const filename = buildAxisDownloadFilename(
        title,
        type,
        season,
        episode,
        bestQuality.resolution,
      );
      triggerBrowserSave(bestQuality.downloadUrl, filename);

      const sizeLabel =
        bestQuality.sizeMb && bestQuality.sizeMb > 0
          ? bestQuality.sizeMb >= 1024
            ? `${(bestQuality.sizeMb / 1024).toFixed(2)} GB`
            : `${Math.round(bestQuality.sizeMb)} MB`
          : null;
      toast.success(
        sizeLabel
          ? `Saving to device files — ${filename} (${sizeLabel})`
          : `Saving to device files — ${filename}`,
      );

      setStatus("started");
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        setStatus("idle");
      }, 3000);
    } catch {
      toast.error("Couldn't start the download. Check your connection and try again.");
      setStatus("idle");
    }
  }

  const label =
    status === "preparing"
      ? "Preparing download"
      : status === "started"
        ? "Download started"
        : `Download ${title}${type === "tv" && episode ? ` episode ${episode}` : ""}`;

  if (compact) {
    return (
      <Button
        type="button"
        variant="glass"
        size="icon"
        disabled={status === "preparing"}
        onClick={handleClick}
        aria-label={label}
        title={label}
        className={cn("size-8 shrink-0 rounded-full sm:size-9", className)}
      >
        {status === "preparing" ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : status === "started" ? (
          <Check className="size-3.5 text-success" />
        ) : (
          <Download className="size-3.5" />
        )}
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant="glass"
      size="lg"
      disabled={status === "preparing"}
      onClick={handleClick}
      className={className}
    >
      {status === "preparing" ? (
        <>
          <Loader2 className="size-4 animate-spin" /> Preparing download...
        </>
      ) : status === "started" ? (
        <>
          <Check className="size-4 text-success" /> Saving to device...
        </>
      ) : (
        <>
          <Download className="size-4" /> Download
        </>
      )}
    </Button>
  );
}


