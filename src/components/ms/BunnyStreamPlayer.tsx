import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useRouter } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowLeft,
  Maximize,
  Minimize,
  RefreshCw,
  SkipForward,
  WifiOff,
} from "lucide-react";
import { SubscriptionRequiredModal } from "@/components/ms/WatchGate";
import { DownloadButton } from "@/components/ms/Premium";
import { supabase } from "@/integrations/supabase/client";
import { FREE_PREVIEW_SECONDS } from "@/lib/subscription-rules";
import type { PreviewBeatAction } from "@/components/ms/VideoPlayer";
import type { WatchHistorySessionMeta } from "@/hooks/use-mini-player";
import { saveWatchProgress } from "@/hooks/use-watch-history";
import {
  formatTimestamp,
  isCompletedProgress,
  MIN_WATCH_HISTORY_SECONDS,
} from "@/lib/watch-history";
import { cn } from "@/lib/utils";

const BUNNY_ALLOWED_ORIGINS = new Set([
  "https://player.mediadelivery.net",
  "https://iframe.mediadelivery.net",
]);

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

function isAllowedBunnyEmbedUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" &&
      BUNNY_ALLOWED_ORIGINS.has(parsed.origin) &&
      (parsed.pathname.startsWith("/embed/") || parsed.pathname.startsWith("/play/"))
    );
  } catch {
    return false;
  }
}

function getNativeFullscreenElement(): Element | null {
  if (typeof document === "undefined") return null;
  const doc = document as FullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

function fmtCountdown(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export type BunnyStreamPlayerProps = {
  embedUrl: string;
  title: string;
  subtitle?: string | undefined;
  poster?: string | undefined;
  startAt?: number | undefined;
  onProgress?: (position: number, duration: number) => void;
  next?: { label: string; episodeId: string } | undefined;
  preview?:
    | {
        remaining: number;
        beat: (action: PreviewBeatAction) => Promise<{ remaining: number; unlimited: boolean }>;
      }
    | undefined;
  backTo?: string | undefined;
  downloadTarget?: { movieId: string } | { episodeId: string } | undefined;
  headerActions?: ReactNode;
  watchHistoryMeta?: WatchHistorySessionMeta | undefined;
};

export function BunnyStreamPlayer({
  embedUrl,
  title,
  subtitle,
  poster,
  startAt = 0,
  onProgress,
  next,
  preview,
  backTo = "/",
  downloadTarget,
  headerActions,
  watchHistoryMeta,
}: BunnyStreamPlayerProps) {
  const router = useRouter();
  const wrapRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const hideTimerRef = useRef<number | undefined>(undefined);
  const loadTimerRef = useRef<number | undefined>(undefined);
  const lastSavedAtRef = useRef(0);
  const positionRef = useRef(startAt);
  const durationRef = useRef(0);
  const hasSeekedInitialRef = useRef(false);
  const accessTokenRef = useRef<string | null>(null);
  const isPlayingRef = useRef(false);
  const activeWatchedSecondsRef = useRef(startAt >= MIN_WATCH_HISTORY_SECONDS ? MIN_WATCH_HISTORY_SECONDS : 0);
  const lastActiveTickMsRef = useRef<number | null>(null);
  const watchHistoryMetaRef = useRef(watchHistoryMeta);
  watchHistoryMetaRef.current = watchHistoryMeta;
  const [resumeBannerSec, setResumeBannerSec] = useState<number | null>(null);

  const validUrl = isAllowedBunnyEmbedUrl(embedUrl);

  const [iframeKey, setIframeKey] = useState(0);
  const [loading, setLoading] = useState(validUrl);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(
    validUrl ? null : "Invalid MovieStream playback URL.",
  );
  const [offline, setOffline] = useState(false);
  const [showHeader, setShowHeader] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [previewLeft, setPreviewLeft] = useState<number | null>(
    preview ? Math.max(0, Math.min(FREE_PREVIEW_SECONDS, preview.remaining)) : null,
  );
  const [locked, setLocked] = useState(preview ? preview.remaining <= 0 : false);

  const sendPlayerCommand = useCallback((method: string, value?: unknown) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(
        JSON.stringify({
          context: "player.js",
          version: "0.0.11",
          method,
          ...(value !== undefined ? { value } : {}),
        }),
        "https://player.mediadelivery.net",
      );
    } catch {
      // Ignore cross-origin postMessage errors during iframe teardown
    }
  }, []);

  const flushActiveWatchDelta = useCallback(() => {
    const last = lastActiveTickMsRef.current;
    if (last === null) return;
    const now = Date.now();
    const deltaSec = (now - last) / 1000;
    if (deltaSec > 0 && deltaSec <= 15) {
      activeWatchedSecondsRef.current += deltaSec;
    }
    lastActiveTickMsRef.current = now;
  }, []);

  const persistProgress = useCallback(
    (force = false, keepalive = false, finishedOverride = false) => {
      if (isPlayingRef.current) flushActiveWatchDelta();
      const pos = Math.max(0, Math.floor(positionRef.current));
      const dur = Math.max(0, Math.floor(durationRef.current));
      if (dur <= 0 && !finishedOverride) return;
      const now = Date.now();
      if (!force && now - lastSavedAtRef.current < 10_000) return;

      const meta = watchHistoryMetaRef.current;
      const isFinished =
        finishedOverride ||
        isCompletedProgress(pos, dur, { creditsStartSeconds: meta?.creditsStartSeconds });
      const watchedSec = Math.floor(activeWatchedSecondsRef.current);
      if (!isFinished && watchedSec < MIN_WATCH_HISTORY_SECONDS) return;

      lastSavedAtRef.current = now;
      onProgress?.(pos, dur);
      if (meta) {
        saveWatchProgress(
          {
            ...meta,
            positionSeconds: pos,
            durationSeconds: dur,
            watchedSeconds: watchedSec,
            finished: isFinished,
            lastWatchedAt: new Date(now).toISOString(),
            ...(isFinished ? { finishedAt: new Date(now).toISOString() } : {}),
          },
          { keepalive, token: accessTokenRef.current },
        );
      }
    },
    [flushActiveWatchDelta, onProgress],
  );

  // Brief "Resuming from MM:SS" notice with Start over button
  useEffect(() => {
    if (startAt >= 10) {
      setResumeBannerSec(Math.floor(startAt));
      const t = window.setTimeout(() => setResumeBannerSec(null), 9_000);
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [startAt]);

  // Keep Supabase token cached for keepalive watch history saves
  useEffect(() => {
    let active = true;
    void supabase.auth
      .getSession()
      .then(({ data }) => {
        if (active) accessTokenRef.current = data.session?.access_token ?? null;
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Flush progress on tab hide / page unload even outside preview mode
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        persistProgress(true, true);
      }
    };
    const onPageHide = () => persistProgress(true, true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [persistProgress]);

  const lockPreview = useCallback(() => {
    setLocked(true);
    setPreviewLeft(0);
    setPlaying(false);
    isPlayingRef.current = false;
    sendPlayerCommand("pause");
    persistProgress(true);
    if (getNativeFullscreenElement()) {
      const doc = document as FullscreenDocument;
      void Promise.resolve(
        doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.(),
      ).catch(() => {});
    }
  }, [persistProgress, sendPlayerCommand]);

  // Keep Supabase token cached for keepalive preview pause flush on pagehide
  useEffect(() => {
    if (!preview) return;
    let active = true;
    void supabase.auth
      .getSession()
      .then(({ data }) => {
        if (active) accessTokenRef.current = data.session?.access_token ?? null;
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [preview]);

  // Monitor network connectivity (synced after mount for SSR hydration parity)
  useEffect(() => {
    if (typeof navigator !== "undefined") {
      setOffline(!navigator.onLine);
    }
    const onOffline = () => {
      setOffline(true);
    };
    const onOnline = () => {
      setOffline(false);
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  // Track native fullscreen changes
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(getNativeFullscreenElement()));
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange as EventListener);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange as EventListener);
    };
  }, []);

  // Load timeout guard so stuck iframes surface a clean Retry state
  useEffect(() => {
    if (!validUrl || locked || !loading) return;
    window.clearTimeout(loadTimerRef.current);
    loadTimerRef.current = window.setTimeout(() => {
      setLoading((stillLoading) => {
        if (stillLoading) {
          setErrorMsg(
            "Video is taking too long to respond. Please check your connection and retry.",
          );
        }
        return false;
      });
    }, 18_000);
    return () => window.clearTimeout(loadTimerRef.current);
  }, [iframeKey, loading, locked, validUrl]);

  // Listen to Bunny Media Player (Player.js) events strictly from player.mediadelivery.net
  useEffect(() => {
    if (!validUrl || locked) return;

    const handleMessage = (event: MessageEvent) => {
      if (!BUNNY_ALLOWED_ORIGINS.has(event.origin)) return;
      let payload: Record<string, unknown> | null = null;
      if (typeof event.data === "string") {
        try {
          payload = JSON.parse(event.data) as Record<string, unknown>;
        } catch {
          return;
        }
      } else if (event.data && typeof event.data === "object") {
        payload = event.data as Record<string, unknown>;
      }
      if (!payload) return;

      const evt = typeof payload["event"] === "string" ? payload["event"] : "";
      if (!evt) return;

      if (evt === "ready") {
        setLoading(false);
        setErrorMsg(null);
        // Subscribe to Player.js playback telemetry
        for (const name of ["play", "pause", "timeupdate", "ended", "error"]) {
          sendPlayerCommand("addEventListener", name);
        }
        if (startAt >= 5 && !hasSeekedInitialRef.current) {
          hasSeekedInitialRef.current = true;
          sendPlayerCommand("setCurrentTime", Math.floor(startAt));
        }
      } else if (evt === "play") {
        setLoading(false);
        setErrorMsg(null);
        setEnded(false);
        setPlaying(true);
        isPlayingRef.current = true;
        lastActiveTickMsRef.current = Date.now();
      } else if (evt === "pause") {
        flushActiveWatchDelta();
        lastActiveTickMsRef.current = null;
        setPlaying(false);
        isPlayingRef.current = false;
        persistProgress(true);
      } else if (evt === "timeupdate") {
        setLoading(false);
        const value = payload["value"] as
          | { seconds?: number; duration?: number }
          | undefined;
        if (value && typeof value.seconds === "number" && Number.isFinite(value.seconds)) {
          positionRef.current = value.seconds;
          if (typeof value.duration === "number" && Number.isFinite(value.duration) && value.duration > 0) {
            durationRef.current = value.duration;
          }
          if (isPlayingRef.current) {
            if (lastActiveTickMsRef.current === null) lastActiveTickMsRef.current = Date.now();
            else flushActiveWatchDelta();
          }
          persistProgress(false);
        }
      } else if (evt === "ended") {
        flushActiveWatchDelta();
        lastActiveTickMsRef.current = null;
        setPlaying(false);
        isPlayingRef.current = false;
        setEnded(true);
        if (durationRef.current > 0) {
          positionRef.current = durationRef.current;
        }
        persistProgress(true, true, true);
      } else if (evt === "error") {
        setLoading(false);
        setPlaying(false);
        isPlayingRef.current = false;
        setErrorMsg("Playback encountered an error. Please retry.");
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [flushActiveWatchDelta, locked, persistProgress, sendPlayerCommand, startAt, validUrl]);

  // Server-enforced free-preview timer & heartbeat: count strictly while playing
  const shouldCountPreview = Boolean(preview && !locked && playing);

  useEffect(() => {
    if (!preview || !shouldCountPreview || locked) return;
    let active = true;

    const sendBeat = (action: PreviewBeatAction) => {
      void preview
        .beat(action)
        .then((res) => {
          if (!active) return;
          if (res.unlimited) {
            setPreviewLeft(null);
            return;
          }
          setPreviewLeft(res.remaining);
          if (res.remaining <= 0) {
            lockPreview();
          }
        })
        .catch(() => {});
    };

    sendBeat("start");
    const beatTimer = window.setInterval(() => sendBeat("tick"), 5000);
    const countdownTimer = window.setInterval(() => {
      setPreviewLeft((prev) => {
        if (prev === null) return null;
        const nextVal = Math.max(0, prev - 1);
        if (nextVal <= 0) {
          lockPreview();
        }
        return nextVal;
      });
    }, 1000);

    const flushPauseKeepalive = () => {
      const token = accessTokenRef.current;
      if (!token) return;
      try {
        void fetch("/api/mobile/preview-heartbeat", {
          method: "POST",
          keepalive: true,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ action: "pause" }),
        });
      } catch {
        // Ignore network errors during unload
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        sendPlayerCommand("pause");
        flushPauseKeepalive();
        persistProgress(true);
      }
    };

    window.addEventListener("pagehide", flushPauseKeepalive);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      active = false;
      window.clearInterval(beatTimer);
      window.clearInterval(countdownTimer);
      window.removeEventListener("pagehide", flushPauseKeepalive);
      document.removeEventListener("visibilitychange", onVisibility);
      sendBeat("pause");
    };
  }, [lockPreview, locked, persistProgress, preview, sendPlayerCommand, shouldCountPreview]);

  // Save watch progress on unmount
  useEffect(() => {
    return () => {
      persistProgress(true);
    };
  }, [persistProgress]);

  // Auto-hide top bar while playing so the dark cinema frame stays uncluttered
  const bumpHeader = useCallback(() => {
    setShowHeader(true);
    window.clearTimeout(hideTimerRef.current);
    if (isPlayingRef.current) {
      hideTimerRef.current = window.setTimeout(() => {
        setShowHeader(false);
      }, 4000);
    }
  }, []);

  useEffect(() => {
    if (!playing) {
      setShowHeader(true);
      window.clearTimeout(hideTimerRef.current);
      return;
    }
    hideTimerRef.current = window.setTimeout(() => setShowHeader(false), 3500);
    return () => window.clearTimeout(hideTimerRef.current);
  }, [playing]);

  const toggleFullscreen = useCallback(async () => {
    const el = wrapRef.current as FullscreenElement | null;
    const doc = document as FullscreenDocument;
    try {
      if (getNativeFullscreenElement()) {
        await (doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.());
      } else if (el) {
        await (el.requestFullscreen?.() ?? el.webkitRequestFullscreen?.());
      }
    } catch {
      // Bunny iframe also provides its own native fullscreen button
    }
  }, []);

  const handleBack = useCallback(() => {
    persistProgress(true);
    if (getNativeFullscreenElement()) {
      const doc = document as FullscreenDocument;
      void Promise.resolve(
        doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.(),
      ).catch(() => {});
    }
    const safeTarget = backTo && backTo.startsWith("/") ? backTo : "/";
    void Promise.resolve(router.navigate({ href: safeTarget, replace: true })).catch(() => {
      if (typeof window !== "undefined") {
        window.location.replace(safeTarget);
      }
    });
  }, [backTo, persistProgress, router]);

  const handleRetry = useCallback(() => {
    if (!validUrl) return;
    setErrorMsg(null);
    setEnded(false);
    setLoading(true);
    setIframeLoaded(false);
    hasSeekedInitialRef.current = false;
    setIframeKey((k) => k + 1);
  }, [validUrl]);

  return (
    <div
      ref={wrapRef}
      onMouseMove={bumpHeader}
      onTouchStart={bumpHeader}
      className="fixed inset-0 z-[60] flex h-[100dvh] w-full flex-col overflow-hidden bg-black text-white select-none"
    >
      {/* Top Netflix-style header bar (only covers top strip, never blocks Bunny bottom controls) */}
      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 top-0 z-20 bg-gradient-to-b from-black/90 via-black/55 to-transparent px-4 pt-3 pb-10 transition-opacity duration-300 sm:px-6 sm:pt-4",
          showHeader || loading || Boolean(errorMsg) || ended
            ? "opacity-100"
            : "opacity-0",
        )}
      >
        <div
          className="pointer-events-auto flex items-center justify-between gap-3"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={handleBack}
              aria-label="Back"
              className="inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white backdrop-blur-sm transition hover:bg-white/20 active:scale-95"
            >
              <ArrowLeft className="size-5" />
            </button>
            <div className="min-w-0">
              <p className="truncate font-display text-lg tracking-wide text-white sm:text-2xl">
                {title}
              </p>
              {subtitle && (
                <p className="truncate text-xs text-white/75 sm:text-sm">
                  {subtitle}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {previewLeft !== null && !locked && (
              <div
                className="flex items-center gap-2 rounded-md border border-primary/40 bg-black/80 px-2.5 py-1.5 text-xs font-medium text-white backdrop-blur-sm"
                data-testid="bunny-preview-countdown"
              >
                <span className="size-2 rounded-full bg-primary" />
                <span>Free preview {fmtCountdown(previewLeft)}</span>
              </div>
            )}
            {headerActions}
            {downloadTarget && !preview && (
              <DownloadButton
                {...downloadTarget}
                compact
                className="hidden sm:inline-flex"
              />
            )}
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
              className="inline-flex size-9 items-center justify-center rounded-full bg-white/10 text-white backdrop-blur-sm transition hover:bg-white/20"
            >
              {isFullscreen ? (
                <Minimize className="size-4" />
              ) : (
                <Maximize className="size-4" />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Main official Bunny Stream Media Player viewport */}
      <div className="relative flex-1 bg-black">
        {validUrl && !locked ? (
          <iframe
            key={iframeKey}
            ref={iframeRef}
            src={embedUrl}
            title={title}
            data-testid="bunny-stream-iframe"
            allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
            onLoad={() => {
              setIframeLoaded(true);
              setLoading(false);
              // Register Player.js listeners immediately on iframe load as well as on ready
              for (const name of ["play", "pause", "timeupdate", "ended", "error"]) {
                sendPlayerCommand("addEventListener", name);
              }
            }}
            onError={() => {
              setLoading(false);
              setErrorMsg("Failed to load the MovieStream player. Please try again.");
            }}
            className="h-full w-full border-0 bg-black"
          />
        ) : (
          <div className="h-full w-full bg-black" />
        )}

        {/* Simple non-blocking loader while embed playback is not ready */}
        {loading && !errorMsg && !offline && !locked && (
          <div
            role="status"
            aria-label="Loading playback"
            data-testid="player-loader"
            className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center"
          >
            <span className="size-11 animate-spin rounded-full border-[3px] border-white/20 border-t-primary" />
          </div>
        )}

        {/* Offline / error overlay */}
        {(errorMsg || offline) && !locked && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/92 px-6 text-center backdrop-blur-sm">
            <div className="max-w-md space-y-4 rounded-2xl border border-white/10 bg-zinc-950/90 p-6 shadow-2xl">
              <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-primary/15 text-primary">
                {offline ? (
                  <WifiOff className="size-6" />
                ) : (
                  <AlertTriangle className="size-6" />
                )}
              </div>
              <div className="space-y-1.5">
                <h2 className="font-display text-2xl text-white">
                  {offline ? "Connection lost" : "Unable to play video"}
                </h2>
                <p className="text-sm text-white/75">
                  {offline
                    ? "Your device appears to be offline. Reconnect to the internet and tap Retry."
                    : errorMsg}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={handleRetry}
                  className="inline-flex h-10 items-center gap-2 rounded-lg bg-primary px-5 text-sm font-semibold text-white transition hover:bg-primary/90"
                >
                  <RefreshCw className="size-4" />
                  Retry
                </button>
                <button
                  type="button"
                  onClick={handleBack}
                  className="inline-flex h-10 items-center gap-2 rounded-lg border border-white/15 bg-white/5 px-5 text-sm font-medium text-white transition hover:bg-white/10"
                >
                  Go back
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Next episode overlay */}
        {ended && next && !locked && (
          <div className="absolute right-4 bottom-16 z-20 max-w-xs rounded-xl border border-white/15 bg-zinc-950/95 p-4 shadow-2xl backdrop-blur-md sm:right-6">
            <p className="text-xs uppercase tracking-wider text-white/60">
              Up next
            </p>
            <p className="mt-1 line-clamp-2 text-sm font-semibold text-white">
              {next.label}
            </p>
            <div className="mt-3 flex items-center gap-2">
              <Link
                to="/watch/episode/$id"
                params={{ id: next.episodeId }}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-4 text-xs font-semibold text-white transition hover:bg-primary/90"
              >
                <SkipForward className="size-3.5" />
                Play next
              </Link>
              <button
                type="button"
                onClick={() => setEnded(false)}
                className="inline-flex h-9 items-center rounded-lg bg-white/10 px-3 text-xs font-medium text-white/80 hover:bg-white/20"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
        {/* Brief resume notification with Start over button */}
        {resumeBannerSec !== null && !errorMsg && !locked && (
          <div
            role="status"
            aria-live="polite"
            className="absolute bottom-16 left-4 z-20 flex items-center gap-3 rounded-lg border border-white/15 bg-black/85 px-3.5 py-2 text-xs text-white shadow-xl backdrop-blur-md sm:left-6 sm:text-sm"
          >
            <span className="tabular-nums text-white/90">
              Resuming from {formatTimestamp(resumeBannerSec)}
            </span>
            <button
              type="button"
              onClick={() => {
                positionRef.current = 0;
                sendPlayerCommand("setCurrentTime", 0);
                setResumeBannerSec(null);
                persistProgress(true);
              }}
              className="rounded-md bg-primary px-2.5 py-1 text-xs font-semibold text-white transition hover:bg-primary/90 active:scale-95"
            >
              Start over
            </button>
          </div>
        )}
      </div>

      {/* Server-enforced 2-minute preview gate modal */}
      {locked && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm">
          <SubscriptionRequiredModal title={title} backTo={backTo} />
        </div>
      )}
    </div>
  );
}
