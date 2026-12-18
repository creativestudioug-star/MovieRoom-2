import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useRouter } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowLeft,
  ExternalLink,
  Info,
  Maximize,
  Minimize,
  Play,
  RefreshCw,
  SkipForward,
  WifiOff,
} from "lucide-react";
import { SubscriptionRequiredModal } from "@/components/ms/WatchGate";
import type { PreviewBeatAction } from "@/components/ms/VideoPlayer";
import { supabase } from "@/integrations/supabase/client";
import {
  incrementAdShieldBlockedCount,
  recordAdShieldBlock,
  useAdShieldState,
} from "@/lib/ad-shield-store";
import { installParentNavigationGuard } from "@/lib/site-ad-blocker";
import { FREE_PREVIEW_SECONDS } from "@/lib/subscription-rules";
import { getCompatibleIframeSandbox } from "@/lib/vidsrc-player";
import { cn } from "@/lib/utils";

const DEFAULT_RIVESTREAM_ORIGIN = "https://www.rivestream.app";
const DEFAULT_VIDSRC_ORIGIN = "https://vidsrc.sh";

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

export function isAllowedRiveStreamClientUrl(
  rawUrl: string | null | undefined,
  allowedOrigin = DEFAULT_RIVESTREAM_ORIGIN,
): boolean {
  if (!rawUrl) return false;
  try {
    const allowed = new URL(allowedOrigin);
    if (allowed.protocol !== "https:") return false;
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.origin === allowed.origin &&
      (parsed.pathname === "/embed" ||
        parsed.pathname === "/embed/agg" ||
        parsed.pathname === "/embed/torrent")
    );
  } catch {
    return false;
  }
}

export function isAllowedVidSrcClientUrl(
  rawUrl: string | null | undefined,
  allowedOrigin = DEFAULT_VIDSRC_ORIGIN,
): boolean {
  if (!rawUrl) return false;
  try {
    const allowed = new URL(allowedOrigin);
    if (allowed.protocol !== "https:") return false;
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" || parsed.origin !== allowed.origin) return false;
    const moviePath = /^\/embed\/movie\/(tt\d{5,10}|\d{1,10})$/i.test(parsed.pathname);
    const tvPath =
      /^\/embed\/tv\/(tt\d{5,10}|\d{1,10})(?:\/\d{1,3}(?:[/-]\d{1,4})?)?$/i.test(parsed.pathname);
    if (moviePath || tvPath) return true;
    if (parsed.pathname === "/embed/movie" || parsed.pathname === "/embed/tv") {
      const imdb = parsed.searchParams.get("imdb");
      const tmdb = parsed.searchParams.get("tmdb");
      return Boolean(
        (imdb && /^tt\d{5,10}$/i.test(imdb)) || (tmdb && /^\d{1,10}$/.test(tmdb)),
      );
    }
    return false;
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

export type RiveStreamEmbedPlayerProps = {
  embedUrl: string | null;
  provider?: "rivestream" | "vidsrc" | undefined;
  allowedOrigin?: string | undefined;
  modeLabel?: string | undefined;
  isResolving?: boolean | undefined;
  resolveError?: string | null | undefined;
  title: string;
  subtitle?: string | undefined;
  poster?: string | undefined;
  backTo?: string | undefined;
  headerActions?: ReactNode;
  onFallbackToPrimary?: (() => void) | undefined;
  primaryLabel?: string | undefined;
  next?: { label: string; episodeId: string } | undefined;
  onProgress?: ((positionSeconds: number, durationSeconds: number, completed?: boolean) => void) | undefined;
  onPlayerCompleted?: (() => void) | undefined;
  supportsPlayerEvents?: boolean | undefined;
  preview?:
    | {
        remaining: number;
        beat: (action: PreviewBeatAction) => Promise<{ remaining: number; unlimited: boolean }>;
      }
    | undefined;
};

/**
 * Responsive RiveStream embed player reusing MovieStream's dark cinema watch layout,
 * fullscreen controls (desktop & mobile fallback), server-verified free preview enforcement,
 * and source switching.
 *
 * Security & cross-origin design:
 * - Strictly validates that `embedUrl` matches the configured RiveStream HTTPS origin and `/embed*` path.
 * - Never attempts to inspect cross-origin iframe contents or extract direct MP4/M3U8 streams.
 * - Does not assume an iframe `load` event guarantees video availability: provides an unobtrusive
 *   switch-source option if the external embed shows no playable stream.
 */
export function RiveStreamEmbedPlayer({
  embedUrl,
  provider = "rivestream",
  allowedOrigin,
  modeLabel,
  isResolving = false,
  resolveError = null,
  title,
  subtitle,
  poster,
  backTo = "/",
  headerActions,
  onFallbackToPrimary,
  primaryLabel = "Primary Stream",
  next,
  onProgress,
  onPlayerCompleted,
  supportsPlayerEvents,
  preview,
}: RiveStreamEmbedPlayerProps) {
  const router = useRouter();
  const wrapRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const loadTimerRef = useRef<number | undefined>(undefined);
  const accessTokenRef = useRef<string | null>(null);
  const lastSavedProgressAtRef = useRef<number>(0);

  const providerName = "MovieStream Player";
  const effectiveModeLabel = modeLabel ?? providerName;
  const effectiveAllowedOrigin =
    allowedOrigin ?? (provider === "vidsrc" ? DEFAULT_VIDSRC_ORIGIN : DEFAULT_RIVESTREAM_ORIGIN);
  const enablePlayerBridge =
    provider === "vidsrc" && (supportsPlayerEvents ?? true);
  const validUrl =
    provider === "vidsrc"
      ? isAllowedVidSrcClientUrl(embedUrl, effectiveAllowedOrigin)
      : isAllowedRiveStreamClientUrl(embedUrl, effectiveAllowedOrigin);
  const adShield = useAdShieldState();
  const [iframeKey, setIframeKey] = useState(0);
  const [iframeLoading, setIframeLoading] = useState(validUrl);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [iframeError, setIframeError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pseudoFullscreen, setPseudoFullscreen] = useState(false);
  const [showCrossOriginTip, setShowCrossOriginTip] = useState(false);
  const [playerStatus, setPlayerStatus] = useState<"idle" | "playing" | "paused">("idle");
  const playerStatusRef = useRef<"idle" | "playing" | "paused">("idle");
  const [previewLeft, setPreviewLeft] = useState<number | null>(
    preview ? Math.max(0, Math.min(FREE_PREVIEW_SECONDS, preview.remaining)) : null,
  );
  const [locked, setLocked] = useState(preview ? preview.remaining <= 0 : false);

  const sandboxAttr = useMemo(
    () => getCompatibleIframeSandbox(effectiveAllowedOrigin),
    [effectiveAllowedOrigin],
  );

  const clickShieldActive = Boolean(
    provider === "vidsrc" &&
      validUrl &&
      embedUrl &&
      !locked &&
      !resolveError &&
      adShield.enabled &&
      adShield.categories.clickShield,
  );

  useEffect(() => {
    playerStatusRef.current = playerStatus;
  }, [playerStatus]);

  // Layer 1: Always guard parent window against popups, new-tab redirects, and focus-steal hijacks
  useEffect(() => {
    if (!adShield.enabled) return;
    return installParentNavigationGuard(
      () => iframeRef.current,
      () => playerStatusRef.current === "playing" || iframeLoaded,
      (detail) => {
        if (detail) {
          recordAdShieldBlock(detail);
        } else {
          incrementAdShieldBlockedCount();
        }
      },
    );
  }, [adShield.enabled, iframeLoaded]);

  const sendVidSrcCommand = useCallback(
    (action: string, value?: number) => {
      if (!enablePlayerBridge || !validUrl || !iframeRef.current?.contentWindow) return;
      try {
        const targetOrigin = new URL(effectiveAllowedOrigin).origin;
        const payload =
          value !== undefined ? { player: true, action, value } : { player: true, action };
        iframeRef.current.contentWindow.postMessage(payload, targetOrigin);
      } catch {
        // Ignore postMessage failures when origin cannot be resolved
      }
    },
    [effectiveAllowedOrigin, enablePlayerBridge, validUrl],
  );

  // Reset iframe state cleanly whenever the embed URL changes (e.g., mode switch or episode switch)
  useEffect(() => {
    setIframeError(null);
    setIframeLoaded(false);
    setShowCrossOriginTip(false);
    setPlayerStatus("idle");
    setIframeLoading(validUrl && !isResolving);
    setIframeKey((k) => k + 1);
  }, [embedUrl, validUrl, isResolving]);

  const lockPreview = useCallback(() => {
    if (enablePlayerBridge) {
      sendVidSrcCommand("pause");
    }
    setLocked(true);
    setPreviewLeft(0);
    setPseudoFullscreen(false);
    if (getNativeFullscreenElement()) {
      const doc = document as FullscreenDocument;
      void Promise.resolve(
        doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.(),
      ).catch(() => {});
    }
  }, [enablePlayerBridge, sendVidSrcCommand]);

  // Listen to VidSrc postMessage PLAYER_EVENT updates (strictly verified against allowedOrigin)
  useEffect(() => {
    if (!enablePlayerBridge || !validUrl || locked) return;
    let expectedOrigin: string;
    try {
      expectedOrigin = new URL(effectiveAllowedOrigin).origin;
    } catch {
      return;
    }

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== expectedOrigin) return;
      const msg = event.data as
        | {
            type?: unknown;
            data?: {
              player_info?: {
                imdb?: string | null;
                tmdb?: string | number | null;
                mediaType?: string | null;
                season?: number | null;
                episode?: number | null;
              };
              player_status?: unknown;
              player_progress?: unknown;
              player_duration?: unknown;
            };
          }
        | null
        | undefined;
      if (!msg || typeof msg !== "object" || msg.type !== "PLAYER_EVENT" || !msg.data) return;

      const status = typeof msg.data.player_status === "string" ? msg.data.player_status : "";
      if (status === "playing") {
        setPlayerStatus("playing");
      } else if (status === "paused" || status === "completed") {
        setPlayerStatus("paused");
      }
      const progress =
        typeof msg.data.player_progress === "number" && Number.isFinite(msg.data.player_progress)
          ? Math.max(0, msg.data.player_progress)
          : null;
      const duration =
        typeof msg.data.player_duration === "number" && Number.isFinite(msg.data.player_duration)
          ? Math.max(0, msg.data.player_duration)
          : 0;

      if (progress !== null) {
        const info = msg.data.player_info;
        const idPart = info?.tmdb ?? info?.imdb;
        if (idPart) {
          try {
            const seasonPart = info?.season ? `_s${info.season}` : "";
            const epPart = info?.episode ? `_e${info.episode}` : "";
            const key = `ms_vidsrc_progress_${info?.mediaType || "video"}_${idPart}${seasonPart}${epPart}`;
            if (status === "completed") {
              window.localStorage.removeItem(key);
            } else {
              window.localStorage.setItem(key, String(Math.floor(progress)));
            }
          } catch {
            // Ignore storage quota errors
          }
        }

        const now = Date.now();
        const isTerminal = status === "paused" || status === "completed" || status === "seeked";
        if (onProgress && (isTerminal || now - lastSavedProgressAtRef.current >= 4_500)) {
          lastSavedProgressAtRef.current = now;
          onProgress(Math.floor(progress), Math.floor(duration), status === "completed");
        }
      }

      if (status === "completed") {
        if (onPlayerCompleted) {
          onPlayerCompleted();
        } else if (next?.episodeId) {
          void router.navigate({ to: "/watch/episode/$id", params: { id: next.episodeId } });
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    effectiveAllowedOrigin,
    enablePlayerBridge,
    locked,
    next?.episodeId,
    onPlayerCompleted,
    onProgress,
    router,
    validUrl,
  ]);

  // Cache Supabase access token for keepalive preview pause flush on pagehide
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

  // Monitor online/offline state
  useEffect(() => {
    if (typeof navigator !== "undefined") {
      setOffline(!navigator.onLine);
    }
    const onOffline = () => setOffline(true);
    const onOnline = () => setOffline(false);
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  // Track native fullscreen changes across standard & WebKit browsers
  useEffect(() => {
    const onFsChange = () => {
      const active = Boolean(getNativeFullscreenElement());
      setIsFullscreen(active);
      if (!active) setPseudoFullscreen(false);
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange as EventListener);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange as EventListener);
    };
  }, []);

  // Gracefully dismiss the loading veil after 3.5s so slow third-party embed sub-resources
  // never trap the user behind a full-screen blocker or falsely destroy a working player.
  useEffect(() => {
    if (!validUrl || locked || isResolving || !iframeLoading) return;
    window.clearTimeout(loadTimerRef.current);
    loadTimerRef.current = window.setTimeout(() => {
      setIframeLoading(false);
      setShowCrossOriginTip(true);
    }, 3_500);
    return () => window.clearTimeout(loadTimerRef.current);
  }, [iframeKey, iframeLoading, isResolving, locked, validUrl]);

  // Server-enforced free-preview timer & heartbeat (same security rules as VideoPlayer & BunnyStreamPlayer)
  const shouldCountPreview = Boolean(preview && !locked && iframeLoaded);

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
    const beatTimer = window.setInterval(() => sendBeat("tick"), 5_000);
    const countdownTimer = window.setInterval(() => {
      setPreviewLeft((prev) => {
        if (prev === null) return null;
        const nextVal = Math.max(0, prev - 1);
        if (nextVal <= 0) {
          lockPreview();
        }
        return nextVal;
      });
    }, 1_000);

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

    window.addEventListener("pagehide", flushPauseKeepalive);
    return () => {
      active = false;
      window.clearInterval(beatTimer);
      window.clearInterval(countdownTimer);
      window.removeEventListener("pagehide", flushPauseKeepalive);
      sendBeat("pause");
    };
  }, [lockPreview, locked, preview, shouldCountPreview]);

  const toggleFullscreen = useCallback(async () => {
    const el = wrapRef.current as FullscreenElement | null;
    const doc = document as FullscreenDocument;
    try {
      if (getNativeFullscreenElement()) {
        await (doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.());
        setPseudoFullscreen(false);
        return;
      }
      if (el && (el.requestFullscreen || el.webkitRequestFullscreen)) {
        await (el.requestFullscreen?.() ?? el.webkitRequestFullscreen?.());
        return;
      }
    } catch {
      // Fall through to full-viewport pseudo-fullscreen fallback (mobile Safari / restricted webviews)
    }
    setPseudoFullscreen((prev) => !prev);
  }, []);

  const handleBack = useCallback(() => {
    if (getNativeFullscreenElement()) {
      const doc = document as FullscreenDocument;
      void Promise.resolve(
        doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.(),
      ).catch(() => {});
    }
    void router.navigate({ to: backTo });
  }, [backTo, router]);

  const handleRetry = useCallback(() => {
    if (!validUrl) return;
    setIframeError(null);
    setIframeLoaded(false);
    setIframeLoading(true);
    setIframeKey((k) => k + 1);
  }, [validUrl]);

  const effectiveError =
    resolveError ||
    iframeError ||
    (!isResolving && embedUrl && !validUrl
      ? "Blocked untrusted playback URL. Only verified MovieStream streams are permitted."
      : !isResolving && !embedUrl
        ? "Unable to load this title on the selected server. Try switching to another server."
        : null);

  const effectiveFullscreen = isFullscreen || pseudoFullscreen;

  return (
    <div
      ref={wrapRef}
      data-testid="rivestream-player-shell"
      data-ms-ui="rivestream-player"
      data-fullscreen={effectiveFullscreen ? "true" : "false"}
      className={cn(
        "fixed inset-0 z-40 flex h-[100dvh] w-full flex-col overflow-hidden bg-black text-white select-none",
        pseudoFullscreen && "z-50",
      )}
    >
      {/* Top MovieStream header bar (stays above iframe without obstructing bottom controls) */}
      <div className="z-20 flex shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-black/95 px-3 py-2.5 sm:px-5 sm:py-3">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <button
            type="button"
            onClick={handleBack}
            aria-label="Back"
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20 sm:size-10"
          >
            <ArrowLeft className="size-5" />
          </button>
          <div className="min-w-0">
            <p className="truncate font-display text-base tracking-wide text-white sm:text-xl">
              {title}
            </p>
            {subtitle && (
              <p className="truncate text-xs text-white/70">{subtitle}</p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {previewLeft !== null && !locked && (
            <div
              className="hidden items-center gap-1.5 rounded-md border border-primary/40 bg-black/80 px-2.5 py-1.5 text-xs font-medium text-white sm:flex"
              data-testid="rivestream-preview-countdown"
            >
              <span className="size-2 rounded-full bg-primary" />
              <span>Free preview {fmtCountdown(previewLeft)}</span>
            </div>
          )}
          {headerActions}
          {next && (
            <Link
              to="/watch/episode/$id"
              params={{ id: next.episodeId }}
              title={`Next: ${next.label}`}
              className="hidden h-9 items-center gap-1.5 rounded-lg border border-white/15 bg-white/10 px-3 text-xs font-medium text-white transition hover:bg-white/20 md:inline-flex"
            >
              <SkipForward className="size-3.5" />
              <span>Next Ep</span>
            </Link>
          )}
          <button
            type="button"
            onClick={toggleFullscreen}
            aria-label={effectiveFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            data-testid="rivestream-fullscreen-btn"
            className="inline-flex size-9 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20"
          >
            {effectiveFullscreen ? (
              <Minimize className="size-4" />
            ) : (
              <Maximize className="size-4" />
            )}
          </button>
        </div>
      </div>

      {/* Main responsive RiveStream iframe viewport */}
      <div className="relative flex-1 bg-black">
        {validUrl && embedUrl && !locked && !resolveError ? (
          <>
            <iframe
              ref={iframeRef}
              key={iframeKey}
              src={embedUrl}
              title={`${title} — ${effectiveModeLabel}`}
              data-testid="rivestream-embed-iframe"
              {...(sandboxAttr ? { sandbox: sandboxAttr } : {})}
              tabIndex={clickShieldActive ? -1 : undefined}
              allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
              allowFullScreen
              referrerPolicy={provider === "vidsrc" ? "origin" : "strict-origin-when-cross-origin"}
              onLoad={() => {
                setIframeLoaded(true);
                setIframeLoading(false);
                // Cross-origin restriction note: iframe load does not guarantee media availability
                setShowCrossOriginTip(true);
              }}
              onError={() => {
                setIframeLoading(false);
                setIframeError(
                  "Could not load the MovieStream player. Try retrying or switch to another server.",
                );
              }}
              className="h-full w-full border-0 bg-black"
            />

            {/* Silent Click-Shield for VidSrc embeds so timed popunder scripts cannot trigger new tabs */}
            {clickShieldActive && (
              <div
                data-testid="vidsrc-click-shield-overlay"
                data-ms-ui="click-shield"
                onPointerDown={(e) => {
                  e.stopPropagation();
                }}
                onMouseDown={(e) => {
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const nextAction = playerStatusRef.current === "playing" ? "pause" : "play";
                  sendVidSrcCommand(nextAction);
                  setPlayerStatus(nextAction === "play" ? "playing" : "paused");
                  recordAdShieldBlock({
                    category: "clickShield",
                    method: "click-shield",
                    target: "Protected video click (kept inside MovieStream)",
                    rule: "MovieStream Click-Shield",
                  });
                }}
                onDoubleClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void toggleFullscreen();
                }}
                onAuxClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  recordAdShieldBlock({
                    category: "clickShield",
                    method: "auxclick",
                    target: "Blocked middle-click new tab over video player",
                    rule: "MovieStream Click-Shield",
                  });
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  recordAdShieldBlock({
                    category: "clickShield",
                    method: "contextmenu",
                    target: "Blocked context-menu trap over video player",
                    rule: "MovieStream Click-Shield",
                  });
                }}
                className={cn(
                  "absolute inset-0 z-10 flex cursor-pointer items-center justify-center transition-colors",
                  playerStatus === "idle" && !iframeLoading
                    ? "bg-black/45 hover:bg-black/35"
                    : "bg-transparent",
                )}
              >
                {playerStatus === "idle" && !iframeLoading && (
                  <button
                    type="button"
                    aria-label="Play video"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      sendVidSrcCommand("play");
                      setPlayerStatus("playing");
                      recordAdShieldBlock({
                        category: "clickShield",
                        method: "click-shield",
                        target: "Protected play click (kept inside MovieStream)",
                        rule: "MovieStream Click-Shield",
                      });
                    }}
                    className="inline-flex h-14 items-center gap-2.5 rounded-full bg-primary px-7 text-sm font-semibold text-white shadow-xl transition hover:scale-[1.02] hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                  >
                    <Play className="size-5 fill-current" />
                    <span>Play</span>
                  </button>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="h-full w-full bg-black" />
        )}

        {/* Cross-origin awareness dismissible tip once loaded */}
        {showCrossOriginTip && !effectiveError && !iframeLoading && !isResolving && !locked && (
          <div className="pointer-events-none absolute inset-x-0 top-3 z-10 flex justify-center px-4">
            <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 rounded-lg border border-white/15 bg-zinc-950/85 px-3 py-1.5 text-xs text-white/80 shadow-lg backdrop-blur-md">
              <Info className="size-3.5 shrink-0 text-primary" />
              <span>
                Playing via {effectiveModeLabel}. If the video does not start, switch sources above.
              </span>
              {validUrl && embedUrl && (
                <a
                  href={embedUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-ms-allow-new-tab="true"
                  className="inline-flex items-center gap-1 font-semibold text-white/90 hover:text-primary hover:underline"
                >
                  <ExternalLink className="size-3" />
                  Open Player
                </a>
              )}
              {onFallbackToPrimary && (
                <button
                  type="button"
                  onClick={onFallbackToPrimary}
                  className="ml-1 font-semibold text-primary hover:underline"
                >
                  Use {primaryLabel}
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowCrossOriginTip(false)}
                aria-label="Dismiss notice"
                className="ml-1 text-white/50 hover:text-white"
              >
                ×
              </button>
            </div>
          </div>
        )}

        {/* Error / Offline overlay with source switching */}
        {(effectiveError || offline) && !locked && (
          <div
            data-testid="rivestream-error-overlay"
            className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/92 px-6 text-center backdrop-blur-sm"
          >
            <div className="max-w-md space-y-4 rounded-2xl border border-white/10 bg-zinc-950/95 p-6 shadow-2xl">
              <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-primary/15 text-primary">
                {offline ? (
                  <WifiOff className="size-6" />
                ) : (
                  <AlertTriangle className="size-6" />
                )}
              </div>
              <div className="space-y-1.5">
                <h2 className="font-display text-2xl text-white">
                  {offline ? "Connection lost" : "Stream temporarily unavailable"}
                </h2>
                <p className="text-sm text-white/75">
                  {offline
                    ? "Your device appears to be offline. Reconnect and tap Retry."
                    : effectiveError}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                {validUrl && embedUrl && (
                  <>
                    <button
                      type="button"
                      onClick={handleRetry}
                      className="inline-flex h-10 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-semibold text-white transition hover:bg-primary/90"
                    >
                      <RefreshCw className="size-4" />
                      Retry
                    </button>
                    <a
                      href={embedUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-ms-allow-new-tab="true"
                      className="inline-flex h-10 items-center gap-2 rounded-lg border border-white/20 bg-white/10 px-4 text-sm font-medium text-white transition hover:bg-white/20"
                    >
                      <ExternalLink className="size-4" />
                      Open Player
                    </a>
                  </>
                )}
                {onFallbackToPrimary && (
                  <button
                    type="button"
                    onClick={onFallbackToPrimary}
                    className="inline-flex h-10 items-center gap-2 rounded-lg border border-white/20 bg-white/10 px-4 text-sm font-medium text-white transition hover:bg-white/20"
                  >
                    Switch to {primaryLabel}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleBack}
                  className="inline-flex h-10 items-center gap-2 rounded-lg border border-white/15 bg-white/5 px-4 text-sm font-medium text-white transition hover:bg-white/10"
                >
                  Go back
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Server-enforced free-preview gate modal */}
      {locked && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm">
          <SubscriptionRequiredModal title={title} backTo={backTo} />
        </div>
      )}
    </div>
  );
}
