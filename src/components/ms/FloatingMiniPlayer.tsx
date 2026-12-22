import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import type Hls from "hls.js";
import { useRouterState } from "@tanstack/react-router";
import {
  GripHorizontal,
  Loader2,
  Maximize2,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  isNativePictureInPictureSupported,
  isVideoInNativePictureInPicture,
  toggleNativePictureInPicture,
  useMiniPlayer,
} from "@/hooks/use-mini-player";
import { VideoBrandOverlay } from "@/components/ms/VideoBrandOverlay";
import { preloadHlsLibrary } from "@/lib/stream-warm";
import { cn } from "@/lib/utils";

function fmtShort(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

function isHlsSource(url: string): boolean {
  return /\.m3u8(?:$|\?)/i.test(url);
}

export function FloatingMiniPlayer() {
  const { session, closeMiniPlayer, expandMiniPlayer, recordLivePosition } = useMiniPlayer();
  const pathname = useRouterState({
    select: (s) => (s.resolvedLocation ?? s.location).pathname,
  });

  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origRight: number;
    origBottom: number;
    moved: boolean;
  } | null>(null);
  const lastProgressSaveRef = useRef(0);
  const previewUsedSecRef = useRef(0);
  const lastTickAtRef = useRef<number | null>(null);

  const [playing, setPlaying] = useState(true);
  const [muted, setMuted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [nativePipActive, setNativePipActive] = useState(false);
  const [nativePipSupported, setNativePipSupported] = useState(false);
  const [sourceIdx, setSourceIdx] = useState(0);
  const [controlsVisible, setControlsVisible] = useState(false);
  const [position, setPosition] = useState<{ right: number; bottom: number }>({
    right: 16,
    bottom: 16,
  });

  const candidateSources = useMemo(() => {
    if (!session) return [];
    const list: string[] = [];
    const pushUnique = (url?: string | null) => {
      const clean = url?.trim();
      if (clean && !list.includes(clean)) list.push(clean);
    };
    pushUnique(session.src);
    pushUnique(session.fallbackUrl);
    for (const u of session.fallbackUrls ?? []) pushUnique(u);
    return list;
  }, [session]);

  const activeSrc = candidateSources[sourceIdx] ?? "";

  // Reset local state whenever a new mini-player session starts
  useEffect(() => {
    if (!session) return;
    setSourceIdx(0);
    setPlaying(session.isPlaying);
    setMuted(session.muted);
    setTime(session.currentTime);
    setDuration(session.duration);
    setLoading(true);
    previewUsedSecRef.current = 0;
    lastTickAtRef.current = null;
    lastProgressSaveRef.current = 0;
  }, [session?.src, session?.returnTo]);

  // Attach MP4 or HLS source and resume seamlessly from session.currentTime
  useEffect(() => {
    const v = videoRef.current;
    if (!session || !v || !activeSrc) return;

    let cancelled = false;
    setLoading(true);
    setNativePipSupported(isNativePictureInPictureSupported(v));

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    // Ensure <meta name="referrer" content="no-referrer"> is active while playing external CDN URLs
    // in Picture-in-Picture so BunnyCDN pull zones never reject Range requests with HTTP 403.
    let restoredMeta: { el: HTMLMetaElement; prev: string | null; created: boolean } | null = null;
    if (typeof document !== "undefined" && document.head && /^https:\/\//i.test(activeSrc)) {
      const existing = document.head.querySelector('meta[name="referrer"]') as HTMLMetaElement | null;
      if (existing) {
        restoredMeta = { el: existing, prev: existing.getAttribute("content"), created: false };
        existing.setAttribute("content", "no-referrer");
      } else {
        const created = document.createElement("meta");
        created.name = "referrer";
        created.content = "no-referrer";
        document.head.appendChild(created);
        restoredMeta = { el: created, prev: null, created: true };
      }
    }

    const startAt = Math.max(0, session.currentTime || 0);
    v.muted = session.muted;
    v.volume = Math.min(1, Math.max(0, session.volume ?? 1));
    v.playbackRate = session.playbackRate || 1;

    const applyStartAndPlay = () => {
      if (cancelled) return;
      if (startAt > 0 && Number.isFinite(v.duration) && v.duration > 0) {
        try {
          v.currentTime = Math.min(startAt, Math.max(0, v.duration - 2));
        } catch {
          // ignore seek error before ready
        }
      } else if (startAt > 0) {
        try {
          v.currentTime = startAt;
        } catch {
          // ignore
        }
      }
      if (session.isPlaying) {
        void v.play().catch(() => {
          // If autoplay with audio was blocked, keep paused cleanly or retry muted
          v.muted = true;
          setMuted(true);
          void v.play().catch(() => {});
        });
      }
    };

    const onLoadedMetadata = () => {
      if (cancelled) return;
      setNativePipSupported(isNativePictureInPictureSupported(v));
      if (Number.isFinite(v.duration) && v.duration > 0) {
        setDuration(v.duration);
      }
      applyStartAndPlay();
    };

    v.addEventListener("loadedmetadata", onLoadedMetadata, { once: true });

    if (isHlsSource(activeSrc) && !v.canPlayType("application/vnd.apple.mpegurl")) {
      void preloadHlsLibrary().then((HlsCtor) => {
        if (cancelled || !v) return;
        if (HlsCtor && HlsCtor.isSupported()) {
          const hls = new HlsCtor({
            enableWorker: true,
            startPosition: startAt > 0 ? startAt : -1,
            maxBufferLength: 20,
            maxMaxBufferLength: 40,
          });
          hlsRef.current = hls;
          hls.loadSource(activeSrc);
          hls.attachMedia(v);
          hls.on(HlsCtor.Events.MANIFEST_PARSED, () => {
            if (cancelled) return;
            if (session.isPlaying) {
              void v.play().catch(() => {});
            }
          });
          hls.on(HlsCtor.Events.ERROR, (_ev, data) => {
            if (data.fatal && !cancelled) {
              hls.destroy();
              hlsRef.current = null;
              setSourceIdx((i) => (i + 1 < candidateSources.length ? i + 1 : i));
            }
          });
        } else {
          v.src = activeSrc;
          v.load();
        }
      });
    } else {
      v.src = activeSrc;
      v.load();
    }

    return () => {
      cancelled = true;
      v.removeEventListener("loadedmetadata", onLoadedMetadata);
      if (restoredMeta) {
        if (restoredMeta.created) {
          restoredMeta.el.remove();
        } else if (restoredMeta.prev !== null) {
          restoredMeta.el.setAttribute("content", restoredMeta.prev);
        } else {
          restoredMeta.el.removeAttribute("content");
        }
      }
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      if (isVideoInNativePictureInPicture(v) && typeof document !== "undefined") {
        void document.exitPictureInPicture?.().catch(() => null);
      }
    };
  }, [activeSrc, session?.returnTo]);

  // Keep native PiP state synced with browser events
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onEnterPip = () => setNativePipActive(true);
    const onLeavePip = () => setNativePipActive(false);
    v.addEventListener("enterpictureinpicture", onEnterPip);
    v.addEventListener("leavepictureinpicture", onLeavePip);
    return () => {
      v.removeEventListener("enterpictureinpicture", onEnterPip);
      v.removeEventListener("leavepictureinpicture", onLeavePip);
    };
  }, [session?.returnTo]);

  // OS Media Session controls while browsing
  useEffect(() => {
    if (!session || typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: session.title,
        artist: session.subtitle || "MovieStream",
        ...(session.poster ? { artwork: [{ src: session.poster }] } : {}),
      });
      navigator.mediaSession.setActionHandler("play", () => {
        void videoRef.current?.play().catch(() => {});
      });
      navigator.mediaSession.setActionHandler("pause", () => {
        videoRef.current?.pause();
      });
      navigator.mediaSession.setActionHandler("seekbackward", () => {
        const v = videoRef.current;
        if (v) v.currentTime = Math.max(0, v.currentTime - 10);
      });
      navigator.mediaSession.setActionHandler("seekforward", () => {
        const v = videoRef.current;
        if (v) v.currentTime = Math.min(v.duration || v.currentTime + 10, v.currentTime + 10);
      });
    } catch {
      // MediaSession not supported in all browsers
    }
    return () => {
      try {
        navigator.mediaSession.setActionHandler("play", null);
        navigator.mediaSession.setActionHandler("pause", null);
        navigator.mediaSession.setActionHandler("seekbackward", null);
        navigator.mediaSession.setActionHandler("seekforward", null);
      } catch {
        // ignore
      }
    };
  }, [session?.title, session?.subtitle, session?.poster]);

  const handleTogglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      void v.play().catch(() => {});
    } else {
      v.pause();
    }
  }, []);

  const handleToggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
  }, []);

  const handleSkip = useCallback((deltaSec: number) => {
    const v = videoRef.current;
    if (!v || !Number.isFinite(v.currentTime)) return;
    const maxT = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : v.currentTime + Math.max(0, deltaSec);
    v.currentTime = Math.min(maxT, Math.max(0, v.currentTime + deltaSec));
    setTime(v.currentTime);
  }, []);

  const handleExpand = useCallback(() => {
    const liveTime = videoRef.current?.currentTime;
    if (session && typeof liveTime === "number" && Number.isFinite(liveTime)) {
      session.onProgress?.(liveTime, videoRef.current?.duration || session.duration);
    }
    expandMiniPlayer(liveTime);
  }, [expandMiniPlayer, session]);

  const handleClose = useCallback(() => {
    const v = videoRef.current;
    if (session && v && Number.isFinite(v.currentTime) && v.currentTime > 0) {
      session.onProgress?.(v.currentTime, v.duration || session.duration);
      recordLivePosition(session.returnTo, v.currentTime, v.duration || session.duration);
    }
    closeMiniPlayer();
  }, [closeMiniPlayer, recordLivePosition, session]);

  const handleNativePip = useCallback(async () => {
    const v = videoRef.current;
    if (!v) return;
    try {
      const entered = await toggleNativePictureInPicture(v);
      setNativePipActive(entered);
    } catch {
      // ignore if user gesture expired
    }
  }, []);

  // Drag-to-reposition (bounded smoothly inside the viewport)
  const handleDragStart = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button, input")) return;
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origRight: position.right,
      origBottom: position.bottom,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleDragMove = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) drag.moved = true;
    if (!drag.moved) return;

    const width = containerRef.current?.offsetWidth ?? 320;
    const height = containerRef.current?.offsetHeight ?? 230;
    const maxRight = Math.max(12, window.innerWidth - width - 12);
    const maxBottom = Math.max(12, window.innerHeight - height - 72);
    const nextRight = Math.min(maxRight, Math.max(12, drag.origRight - dx));
    const nextBottom = Math.min(maxBottom, Math.max(12, drag.origBottom - dy));
    setPosition({ right: nextRight, bottom: nextBottom });
  };

  const handleDragEnd = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragStateRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  // Never render on /watch routes or when no session is active
  if (!session || pathname.startsWith("/watch")) return null;

  const progressPct = duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0;

  return (
    <div
      ref={containerRef}
      role="region"
      aria-label={`Picture-in-Picture: ${session.title}`}
      style={{ right: `${position.right}px`, bottom: `${position.bottom}px` }}
      onMouseEnter={() => setControlsVisible(true)}
      onMouseLeave={() => setControlsVisible(false)}
      className="fixed z-50 w-[268px] overflow-hidden rounded-xl border border-border/90 bg-background/95 shadow-2xl shadow-black/70 backdrop-blur-md sm:w-[336px]"
    >
      {/* Video surface + draggable header */}
      <div
        onPointerDown={handleDragStart}
        onPointerMove={handleDragMove}
        onPointerUp={handleDragEnd}
        onPointerCancel={handleDragEnd}
        className="group relative aspect-video w-full cursor-grab select-none bg-black active:cursor-grabbing"
      >
        <video
          ref={videoRef}
          poster={session.poster}
          playsInline
          preload="auto"
          {...({ "webkit-playsinline": "true", referrerPolicy: "no-referrer" } as Record<string, string>)}
          onPlay={() => {
            setPlaying(true);
            lastTickAtRef.current = Date.now();
          }}
          onPause={() => {
            setPlaying(false);
            lastTickAtRef.current = null;
          }}
          onWaiting={() => setLoading(true)}
          onPlaying={() => setLoading(false)}
          onCanPlay={() => setLoading(false)}
          onDurationChange={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDuration(d);
          }}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            const cur = v.currentTime;
            const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : duration;
            setTime(cur);

            // Enforce free-preview ceiling if active
            if (typeof session.previewRemaining === "number" && !v.paused) {
              const now = Date.now();
              if (lastTickAtRef.current != null) {
                previewUsedSecRef.current += Math.max(0, (now - lastTickAtRef.current) / 1000);
              }
              lastTickAtRef.current = now;
              if (previewUsedSecRef.current >= session.previewRemaining) {
                v.pause();
                expandMiniPlayer(cur);
                return;
              }
            }

            // Persist progress & live handoff every ~4 seconds
            const nowMs = Date.now();
            if (nowMs - lastProgressSaveRef.current >= 4_000) {
              lastProgressSaveRef.current = nowMs;
              recordLivePosition(session.returnTo, cur, dur);
              session.onProgress?.(cur, dur);
            }
          }}
          onError={() => {
            if (sourceIdx + 1 < candidateSources.length) {
              setSourceIdx((i) => i + 1);
            } else {
              setLoading(false);
            }
          }}
          onClick={() => setControlsVisible((v) => !v)}
          className="size-full object-contain"
        />

        <VideoBrandOverlay videoRef={videoRef} compact />

        {loading && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/35">
            <Loader2 className="size-6 animate-spin text-primary" />
          </div>
        )}

        {/* Top drag bar + quick expand/close controls */}
        <div
          className={cn(
            "absolute inset-x-0 top-0 z-10 flex items-center justify-between gap-1 bg-gradient-to-b from-black/85 via-black/45 to-transparent px-2 py-1.5 transition-opacity duration-150",
            controlsVisible || !playing ? "opacity-100" : "opacity-85 sm:opacity-0 sm:group-hover:opacity-100",
          )}
        >
          <span className="inline-flex items-center gap-1 rounded bg-black/50 px-1.5 py-0.5 text-[10px] font-semibold text-white/90">
            <GripHorizontal className="size-3 text-white/70" />
            PiP
          </span>
          <div className="flex items-center gap-1">
            {nativePipSupported && (
              <button
                type="button"
                onClick={() => void handleNativePip()}
                aria-label={nativePipActive ? "Exit window Picture-in-Picture" : "Pop out window Picture-in-Picture"}
                title={nativePipActive ? "Exit window PiP" : "Pop out over other apps"}
                className={cn(
                  "flex size-7 items-center justify-center rounded-md bg-black/55 text-white transition hover:bg-black/80",
                  nativePipActive && "text-primary",
                )}
              >
                <PictureInPicture2 className="size-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={handleExpand}
              aria-label="Return to full player"
              title="Expand to full player"
              className="flex size-7 items-center justify-center rounded-md bg-black/55 text-white transition hover:bg-black/80"
            >
              <Maximize2 className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close Picture-in-Picture"
              title="Close"
              className="flex size-7 items-center justify-center rounded-md bg-black/55 text-white transition hover:bg-destructive/90"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>

        {/* Center playback controls */}
        <div
          className={cn(
            "pointer-events-none absolute inset-0 flex items-center justify-center gap-3 transition-opacity duration-150",
            controlsVisible || !playing ? "opacity-100" : "opacity-0 group-hover:opacity-100",
          )}
        >
          {!session.isLive && (
            <button
              type="button"
              onClick={() => handleSkip(-10)}
              aria-label="Back 10 seconds"
              className="pointer-events-auto flex size-8 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm transition hover:bg-black/85"
            >
              <RotateCcw className="size-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={handleTogglePlay}
            aria-label={playing ? "Pause" : "Play"}
            className="pointer-events-auto flex size-10 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-lg transition hover:scale-105"
          >
            {playing ? (
              <Pause className="size-4 fill-current" />
            ) : (
              <Play className="ml-0.5 size-4 fill-current" />
            )}
          </button>
          {!session.isLive && (
            <button
              type="button"
              onClick={() => handleSkip(10)}
              aria-label="Forward 10 seconds"
              className="pointer-events-auto flex size-8 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm transition hover:bg-black/85"
            >
              <RotateCw className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Interactive progress scrubber */}
      {!session.isLive && (
        <div
          role="slider"
          aria-label="Mini-player seek bar"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration || 0)}
          aria-valuenow={Math.round(time)}
          tabIndex={0}
          onClick={(e) => {
            const v = videoRef.current;
            if (!v || !duration) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
            v.currentTime = ratio * duration;
            setTime(v.currentTime);
          }}
          className="group/bar relative h-1.5 w-full cursor-pointer bg-muted transition-[height] hover:h-2"
        >
          <div
            className="h-full bg-primary transition-[width] duration-150"
            style={{ width: `${progressPct}%` }}
          />
        </div>
      )}

      {/* Compact info & volume footer */}
      <div className="flex items-center justify-between gap-2 px-2.5 py-2">
        <button
          type="button"
          onClick={handleExpand}
          className="min-w-0 flex-1 text-left focus-visible:outline-none"
          title="Return to full player"
        >
          <p className="truncate text-xs font-semibold text-foreground hover:text-primary">
            {session.title}
          </p>
          <p className="truncate text-[10px] text-muted-foreground">
            {session.isLive
              ? "LIVE"
              : `${fmtShort(time)} / ${fmtShort(duration)}${session.subtitle ? ` · ${session.subtitle}` : ""}`}
          </p>
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={handleToggleMute}
            aria-label={muted ? "Unmute" : "Mute"}
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            {muted ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
          </button>
          <button
            type="button"
            onClick={handleTogglePlay}
            aria-label={playing ? "Pause" : "Play"}
            className="flex size-7 items-center justify-center rounded-md text-foreground transition hover:bg-accent"
          >
            {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="size-3.5 fill-current" />}
          </button>
        </div>
      </div>
    </div>
  );
}
