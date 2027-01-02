import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import type Hls from "hls.js";
import { Link, useRouter } from "@tanstack/react-router";
import {
  AlertCircle, ArrowLeft, Captions, Download, ExternalLink, Maximize, Maximize2, Minimize, Pause, PictureInPicture2, Play, RefreshCw, Settings, SkipForward, Volume2, VolumeX, RotateCcw, RotateCw, X,
} from "lucide-react";
import { toast } from "sonner";
import { Slider } from "@/components/ui/slider";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SubscriptionRequiredModal } from "@/components/ms/WatchGate";
import { DownloadButton } from "@/components/ms/Premium";
import { triggerBrowserSave } from "@/lib/download-manager";
import { VideoBrandOverlay } from "@/components/ms/VideoBrandOverlay";
import {
  isNativePictureInPictureSupported,
  isVideoInNativePictureInPicture,
  toggleNativePictureInPicture,
  type PlayerControllerHandle,
  type PlayerMode,
  type WatchHistorySessionMeta,
} from "@/hooks/use-mini-player";
import { saveWatchProgress } from "@/hooks/use-watch-history";
import {
  formatTimestamp,
  isCompletedProgress,
  MIN_WATCH_HISTORY_SECONDS,
} from "@/lib/watch-history";
import { supabase } from "@/integrations/supabase/client";
import {
  captureAudioDecodeSnapshot,
  ensureNativeAudioTrackEnabled,
  evaluateAudioHealth,
  pickBestHlsAudioTrackIndex,
  selectNativeAudioTrack,
  type AudioDecodeSnapshot,
  type AudioLossReason,
  type AudioMetricsVideoElement,
} from "@/lib/audio-recovery";
import { computeRetryBackoffMs } from "@/lib/direct-cdn";
import {
  readNetworkHint,
  reportPlaybackMetric,
  selectAdaptiveMp4Quality,
  selectNextHigherMp4Quality,
  type PlaybackTelemetryContext,
} from "@/lib/playback-metrics";
import { logPlaybackStage } from "@/lib/playback-diagnostics";
import type { StreamAudioSource } from "@/lib/stream.functions";
import { FREE_PREVIEW_SECONDS } from "@/lib/subscription-rules";
import { preconnectMediaOrigin, preloadHlsLibrary, warmEpisodeStream } from "@/lib/stream-warm";
import { useDataSaver } from "@/lib/data-saver";
import {
  AUDIO_BOOST_LEVELS,
  disposeVideoAudioBoost,
  formatAudioBoostPercent,
  getMediaOriginKey,
  isCorsOriginBlocked,
  isKnownCorsSafeMediaUrl,
  isWebAudioBoostAttached,
  markCorsOriginBlocked,
  syncVideoAudioBoost,
  useAudioBoost,
} from "@/lib/audio-boost";
import { cn } from "@/lib/utils";

type Level = { index: number; height: number };
type AudioTrackOption = { id: string; label: string };

export type PreviewBeatAction = "start" | "tick" | "pause";

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
  webkitFullscreenEnabled?: boolean;
};

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

type WebKitVideoElement = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
  webkitSupportsFullscreen?: boolean;
};

type LockableOrientation = ScreenOrientation & {
  lock?: (orientation: "landscape" | "portrait" | "any" | "natural") => Promise<void>;
  unlock?: () => void;
};

function getNativeFullscreenElement(): Element | null {
  if (typeof document === "undefined") return null;
  const doc = document as FullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

function isConstrainedConnection(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  }).connection;
  if (!conn) return false;
  return Boolean(conn.saveData || conn.effectiveType === "2g" || conn.effectiveType === "slow-2g" || conn.effectiveType === "3g");
}

function fmt(t: number) {
  if (!Number.isFinite(t)) return "0:00";
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

export type ExternalSubtitleTrack = {
  id: string;
  label: string;
  srclang: string;
  src: string;
  default?: boolean;
};

export type ExternalQualitySource = {
  resolution: number;
  label: string;
  url: string;
  downloadUrl?: string | null;
  sizeMb?: number | null;
};

export function VideoPlayer({
  src,
  fallbackUrl,
  fallbackUrls,
  movieId,
  externalMovieId,
  alternateAudioSources,
  qualitySources,
  maxAutoResolution,
  subtitleTracks,
  title,
  subtitle,
  poster,
  startAt = 0,
  subtitleUrl,
  subtitleLabel,
  onProgress,
  onSourceExpired,
  next,
  nextHref,
  preview,
  backTo = "/",
  onBack,
  watchUrl,
  downloadTarget,
  directDownload,
  isLive = false,
  telemetryContext,
  headerActions,
  watchHistoryMeta,
  presentationMode = "full",
  onMinimize,
  onRestore,
  onCloseMini,
  onRegisterController,
}: {
  /** Free-preview mode: seconds left, and a server heartbeat that returns the authoritative remaining time. */
  preview?: {
    remaining: number;
    beat: (action: PreviewBeatAction) => Promise<{ remaining: number; unlimited: boolean }>;
  } | undefined;
  src: string;
  /** Optional fallback URL used automatically if the primary CDN URL stalls or errors. */
  fallbackUrl?: string | null | undefined;
  /** Ordered list of authorized alternative direct CDN URLs (tried deterministically, never randomly rotated). */
  fallbackUrls?: string[] | undefined;
  /** Optional movie UUID for server-side playback failure diagnostics. */
  movieId?: string | undefined;
  /** Optional stable external movie ID for CDN link diagnostics. */
  externalMovieId?: string | null | undefined;
  /** Optional alternate server-authorized audio sources (e.g. Original vs Translated) for audio switching / recovery. */
  alternateAudioSources?: StreamAudioSource[] | undefined;
  /** Optional direct multi-quality MP4 sources (e.g. 1080p, 720p, 480p) for auto + manual quality switching. */
  qualitySources?: ExternalQualitySource[] | undefined;
  /** Optional resolution cap for automatic MP4 startup selection (e.g. 720 for faster initial start). */
  maxAutoResolution?: number | undefined;
  /** Optional external WebVTT subtitle tracks (e.g. from /api/yocinema-axis/subtitle). */
  subtitleTracks?: ExternalSubtitleTrack[] | undefined;
  title: string;
  subtitle?: string | undefined;
  poster?: string | undefined;
  startAt?: number | undefined;
  subtitleUrl?: string | null;
  subtitleLabel?: string | null;
  onProgress?: (position: number, duration: number) => void;
  /** Optional callback invoked when a direct expiring link fails mid-playback so the host route can fetch a fresh URL. Return `false` if refreshes are exhausted. */
  onSourceExpired?: (() => Promise<boolean | void> | boolean | void) | undefined;
  next?: { label: string; episodeId: string } | undefined;
  /** Optional arbitrary link for "Up next" (used by YoCinema Axis TV episodes). */
  nextHref?: { label: string; href: string } | undefined;
  backTo?: string | undefined;
  /** Optional custom callback for inline or persistent players. */
  onBack?: (() => void) | undefined;
  /** Exact watch route URL used to restore this video. */
  watchUrl?: string | undefined;
  downloadTarget?: { movieId: string } | { episodeId: string } | undefined;
  /** Direct self-authorizing download link (no headers needed) for premium users. */
  directDownload?: { url: string; filename: string } | undefined;
  /** Live stream mode (hides duration/seek bar and shows a LIVE badge). */
  isLive?: boolean | undefined;
  /** Optional non-PII playback telemetry metadata (provider, streamFetchMs, Play click timestamp). */
  telemetryContext?: PlaybackTelemetryContext | undefined;
  /** Optional actions rendered inside the player top bar (e.g. playback source selector). */
  headerActions?: ReactNode;
  /** Rich metadata persisted to cross-device & guest watch history. */
  watchHistoryMeta?: WatchHistorySessionMeta | undefined;
  /** Controls whether the single mounted player renders full-viewport or as a floating corner mini-player. */
  presentationMode?: PlayerMode | undefined;
  /** Minimizes this persistent player without unmounting `<video>`. */
  onMinimize?: (() => void) | undefined;
  /** Restores this persistent player back to full watch mode. */
  onRestore?: (() => void) | undefined;
  /** Stops and closes this persistent player from mini mode. */
  onCloseMini?: (() => void) | undefined;
  /** Registers imperative handles on the root persistent player provider. */
  onRegisterController?: ((handle: PlayerControllerHandle | null) => void) | undefined;
}) {
  const router = useRouter();
  const { active: dataSaverActive, setMode: setDataSaverMode } = useDataSaver();
  const { boost: audioBoost, setBoost: setAudioBoostLevel } = useAudioBoost();
  const [boostCorsOptInOrigin, setBoostCorsOptInOrigin] = useState<string | null>(null);
  const [corsBlockTick, setCorsBlockTick] = useState(0);
  const effectiveMaxAutoResolution = dataSaverActive
    ? Math.min(maxAutoResolution ?? 480, 480)
    : maxAutoResolution;
  const isMini = presentationMode === "mini";
  const [nativePip, setNativePip] = useState(false);
  const [nativePipSupported, setNativePipSupported] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const hideTimer = useRef<number | undefined>(undefined);
  const backInFlightRef = useRef(false);
  const backResetTimer = useRef<number | undefined>(undefined);
  const retryTimer = useRef<number | undefined>(undefined);
  const stallTimer = useRef<number | undefined>(undefined);
  const bufferingDelayTimer = useRef<number | undefined>(undefined);
  const networkStallTimer = useRef<number | undefined>(undefined);
  const persistentStallTimer = useRef<number | undefined>(undefined);
  const longBufferingTimer = useRef<number | undefined>(undefined);
  const sourceRefreshTimer = useRef<number | undefined>(undefined);
  const playAttemptInFlightRef = useRef(false);
  const playAttemptSeqRef = useRef(0);
  const playAttemptStartedAtRef = useRef(0);
  const autoplayBlockedRef = useRef(false);
  const lastSave = useRef(0);
  const lastSeekHintAt = useRef(0);
  const lastKnownTimeRef = useRef(0);
  const mp4RetryCountRef = useRef(0);
  const accessTokenRef = useRef<string | null>(null);
  const lastPointerTypeRef = useRef<string>("mouse");
  const menuOpenCountRef = useRef(0);
  const savedScrollYRef = useRef(0);
  const volumeRef = useRef(1);
  const mutedRef = useRef(false);
  const audioRecoveryAttemptsRef = useRef(0);
  const hlsAudioSwapAttemptedRef = useRef(false);
  const audioBaselineRef = useRef<AudioDecodeSnapshot | null>(null);
  const peakAudioBytesRef = useRef(0);
  const wantsToPlayRef = useRef(true);
  const lastPauseWasUserRef = useRef(false);
  const sourceChangingRef = useRef(false);
  const autoPlayRetryCountRef = useRef(0);
  const lastPlayEventAtRef = useRef(0);
  const rapidPauseTimestampsRef = useRef<number[]>([]);
  const hasFirstFrameRef = useRef(false);
  // Playback performance instrumentation refs
  const loadStartPerfRef = useRef(0);
  const playerInitMsRef = useRef<number | undefined>(undefined);
  const startupReportedRef = useRef(false);
  const rebufferStartedAtRef = useRef<number | null>(null);
  const rebufferCountRef = useRef(0);
  const rebufferDurationMsRef = useRef(0);
  const activeResolutionRef = useRef<number | undefined>(undefined);
  const telemetryCtxRef = useRef<PlaybackTelemetryContext | undefined>(telemetryContext);
  telemetryCtxRef.current = telemetryContext;

  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [autoplayMuted, setAutoplayMuted] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [audioTracks, setAudioTracks] = useState<AudioTrackOption[]>([]);
  const [selectedAudioTrack, setSelectedAudioTrack] = useState<string>("primary");
  const [activeAltAudioId, setActiveAltAudioId] = useState<string | null>(null);
  const [audioLostBanner, setAudioLostBanner] = useState(false);
  const [audioRecovering, setAudioRecovering] = useState(false);
  const [rate, setRate] = useState("1");
  const [levels, setLevels] = useState<Level[]>([]);
  const [quality, setQuality] = useState("-1");
  const [autoHlsHeight, setAutoHlsHeight] = useState<number | null>(null);
  const [selectedExternalQualityUrl, setSelectedExternalQualityUrl] = useState<string | null>(null);
  const [autoStepDownUrl, setAutoStepDownUrl] = useState<string | null>(null);
  const autoMaxResCeilingRef = useRef<number>(maxAutoResolution ?? 720);
  const autoSteadyPlaySinceRef = useRef<number | null>(null);
  const [subs, setSubs] = useState<{ id: string; label: string }[]>([]);
  const [sub, setSub] = useState("off");
  const [subDelaySec, setSubDelaySec] = useState(0);
  const appliedSubDelayRef = useRef<Map<TextTrack, number>>(new Map());
  const sourceExpiredTriggeredRef = useRef(false);
  const [nativeFull, setNativeFull] = useState(false);
  const [iosVideoFull, setIosVideoFull] = useState(false);
  const [pseudoFull, setPseudoFull] = useState(false);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number } | null>(null);
  const [showUi, setShowUi] = useState(true);
  const [loading, setLoading] = useState(true);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [slowBuffering, setSlowBuffering] = useState(false);
  const [isOffline, setIsOffline] = useState(false);
  const [fallbackIndex, setFallbackIndex] = useState(-1);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const [previewLeft, setPreviewLeft] = useState<number | null>(preview ? Math.max(0, preview.remaining) : null);
  const reportedFailureKeysRef = useRef<Set<string>>(new Set());
  const slowBufferingTimerRef = useRef<number | undefined>(undefined);
  // Active playback timer (strictly excludes paused time) to enforce the 60s watch-history rule.
  const activeWatchedSecondsRef = useRef(0);
  const lastActiveTickMsRef = useRef<number | null>(null);
  const [resumeBannerSec, setResumeBannerSec] = useState<number | null>(null);
  const resumeBannerShownForRef = useRef<string | null>(null);

  volumeRef.current = volume;
  mutedRef.current = muted;

  // Deterministic ordered list of authorized alternative CDN URLs (never randomly rotated or mutated)
  const orderedFallbacks = useMemo(() => {
    const out: string[] = [];
    const add = (u: string | null | undefined) => {
      const t = u?.trim();
      if (t && t !== src && !out.includes(t)) out.push(t);
    };
    add(fallbackUrl);
    for (const u of fallbackUrls ?? []) add(u);
    return out;
  }, [src, fallbackUrl, fallbackUrls]);

  const currentFallbackSrc =
    fallbackIndex >= 0 && fallbackIndex < orderedFallbacks.length
      ? orderedFallbacks[fallbackIndex] ?? null
      : null;

  // Bandwidth-aware automatic MP4 quality selection (caps Auto at effectiveMaxAutoResolution; Data-Saver caps at 480p)
  const autoExternalQuality = useMemo(() => {
    if (!qualitySources || qualitySources.length === 0) return null;
    return selectAdaptiveMp4Quality(qualitySources, readNetworkHint(), effectiveMaxAutoResolution);
  }, [qualitySources, effectiveMaxAutoResolution]);

  const selectedAltSource = activeAltAudioId
    ? alternateAudioSources?.find((a) => a.id === activeAltAudioId) ?? null
    : null;
  const effectiveAutoQuality = autoStepDownUrl
    ? qualitySources?.find((q) => q.url === autoStepDownUrl) ?? autoExternalQuality
    : autoExternalQuality;
  const activeQualityObj = selectedExternalQualityUrl
    ? qualitySources?.find((q) => q.url === selectedExternalQualityUrl) ?? null
    : effectiveAutoQuality;
  const activeQualitySource = activeQualityObj?.url ?? null;
  const activeSrc =
    selectedAltSource?.url ??
    (selectedExternalQualityUrl
      ? activeQualitySource
      : currentFallbackSrc ?? activeQualitySource) ??
    src;

  activeResolutionRef.current =
    activeQualityObj?.resolution ??
    (quality !== "-1" ? levels.find((l) => String(l.index) === quality)?.height : autoHlsHeight ?? undefined);

  // Only set crossOrigin="anonymous" on <video> when an attached subtitle track is genuinely cross-origin.
  // Same-origin /api/* VTT tracks do not require CORS on the video element, avoiding unnecessary CORS preflight/blocks on direct MP4 CDNs.
  const requiresCrossOriginForSubtitles = useMemo(() => {
    const urls = [subtitleUrl, ...(subtitleTracks ?? []).map((t) => t.src)].filter(
      (u): u is string => typeof u === "string" && u.trim().length > 0,
    );
    if (urls.length === 0) return false;
    const currentOrigin = typeof window !== "undefined" ? window.location.origin : "";
    return urls.some((u) => {
      const trimmed = u.trim();
      if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return false;
      try {
        const parsed = new URL(trimmed, currentOrigin || "https://localhost");
        return Boolean(currentOrigin) && parsed.origin !== currentOrigin;
      } catch {
        return false;
      }
    });
  }, [subtitleUrl, subtitleTracks]);

  // CORS-safe Web Audio loudness boost (100%–300% + dialogue-leveling compressor):
  // - Always safe for HLS via hls.js MSE (blob:) and same-origin/verified CORS MP4 CDNs (e.g. Axis).
  // - Never enables crossOrigin="anonymous" on unverified CDNs unless the user explicitly asks to boost,
  //   and falls back automatically to normal volume if a server rejects CORS.
  const sourceOriginKey = useMemo(() => getMediaOriginKey(activeSrc), [activeSrc]);
  const corsBlockedForOrigin = useMemo(
    () => (corsBlockTick >= 0 ? isCorsOriginBlocked(sourceOriginKey) : false),
    [sourceOriginKey, corsBlockTick],
  );
  const isHlsSource = /\.m3u8($|\?)/i.test(activeSrc);
  const isHlsMse =
    isHlsSource &&
    typeof document !== "undefined" &&
    !document.createElement("video").canPlayType("application/vnd.apple.mpegurl");
  const isKnownCorsSafe = useMemo(() => isKnownCorsSafeMediaUrl(activeSrc), [activeSrc]);
  const boostOptedInForOrigin =
    Boolean(sourceOriginKey) && boostCorsOptInOrigin === sourceOriginKey;
  const keepCorsForAttachedGraph =
    !corsBlockedForOrigin &&
    (isKnownCorsSafe || boostOptedInForOrigin) &&
    isWebAudioBoostAttached(video.current);
  const needsCorsForBoost =
    !isHlsMse &&
    !corsBlockedForOrigin &&
    (keepCorsForAttachedGraph ||
      (audioBoost > 1 && (isKnownCorsSafe || boostOptedInForOrigin)));
  const videoCrossOrigin: "anonymous" | undefined =
    requiresCrossOriginForSubtitles || needsCorsForBoost ? "anonymous" : undefined;
  const videoCrossOriginRef = useRef<"anonymous" | undefined>(videoCrossOrigin);
  videoCrossOriginRef.current = videoCrossOrigin;
  const canUseWebAudioBoost =
    !corsBlockedForOrigin && (isHlsMse || isKnownCorsSafe || boostOptedInForOrigin);
  const audioBoostActive = canUseWebAudioBoost && audioBoost > 1;

  const handleSelectAudioBoost = useCallback(
    (targetLevel: number) => {
      if (corsBlockedForOrigin) {
        toast.info("Audio boost isn't supported on this video server.");
        return;
      }
      const nextLevel = setAudioBoostLevel(targetLevel);
      const v = video.current;
      if (v && Number.isFinite(v.currentTime) && v.currentTime > 1) {
        lastKnownTimeRef.current = v.currentTime;
      }
      if (
        nextLevel > 1 &&
        !isHlsMse &&
        !isKnownCorsSafe &&
        sourceOriginKey &&
        boostCorsOptInOrigin !== sourceOriginKey
      ) {
        hasFirstFrameRef.current = false;
        setBoostCorsOptInOrigin(sourceOriginKey);
        toast.info(`Enabling ${formatAudioBoostPercent(nextLevel)} sound boost…`);
        return;
      }
      if (v) {
        void syncVideoAudioBoost(v, nextLevel, {
          canUseWebAudio: canUseWebAudioBoost,
        });
      }
      toast.success(
        nextLevel > 1
          ? `Sound boost: ${formatAudioBoostPercent(nextLevel)}`
          : "Sound boost off (100%)",
      );
    },
    [
      corsBlockedForOrigin,
      setAudioBoostLevel,
      isHlsMse,
      isKnownCorsSafe,
      sourceOriginKey,
      boostCorsOptInOrigin,
      canUseWebAudioBoost,
    ],
  );

  const handleCycleAudioBoost = useCallback(() => {
    if (corsBlockedForOrigin) {
      toast.info("Audio boost isn't supported on this video server.");
      return;
    }
    // If the user is on an unverified CDN where default 150% wasn't active yet, turn it ON first
    if (!canUseWebAudioBoost && audioBoost > 1) {
      handleSelectAudioBoost(audioBoost);
      return;
    }
    const idx = AUDIO_BOOST_LEVELS.indexOf(audioBoost);
    const nextLevel = AUDIO_BOOST_LEVELS[(idx + 1) % AUDIO_BOOST_LEVELS.length] ?? 1.5;
    handleSelectAudioBoost(nextLevel);
  }, [corsBlockedForOrigin, canUseWebAudioBoost, audioBoost, handleSelectAudioBoost]);

  // Automatically step down one quality tier in Auto mode if progressive MP4 startup or playback stalls.
  const stepDownExternalQuality = useCallback((): boolean => {
    if (selectedExternalQualityUrl !== null || !qualitySources || qualitySources.length < 2) {
      return false;
    }
    const currentRes = activeQualityObj?.resolution ?? 1080;
    const lighter = [...qualitySources]
      .filter((q) => q.resolution > 0 && q.resolution < currentRes && q.url !== activeSrc)
      .sort((a, b) => b.resolution - a.resolution)[0];
    if (!lighter) return false;
    const v = video.current;
    if (v && Number.isFinite(v.currentTime) && v.currentTime > 1) {
      lastKnownTimeRef.current = v.currentTime;
    }
    // Remember this ceiling so Auto mode never loops back up into a tier that just stalled
    autoMaxResCeilingRef.current = Math.min(autoMaxResCeilingRef.current, lighter.resolution);
    autoSteadyPlaySinceRef.current = null;
    rebufferCountRef.current = 0;
    setAutoStepDownUrl(lighter.url);
    toast.info(`Switched to ${lighter.label} for smoother playback`);
    return true;
  }, [selectedExternalQualityUrl, qualitySources, activeQualityObj?.resolution, activeSrc]);

  // Smoothly step up one quality tier in Auto mode once playback starts fast and runs smoothly with healthy buffer.
  const maybeStepUpExternalQuality = useCallback(
    (v: HTMLVideoElement) => {
      if (
        dataSaverActive ||
        selectedExternalQualityUrl !== null ||
        previewLeft !== null ||
        !qualitySources ||
        qualitySources.length < 2 ||
        !hasFirstFrameRef.current ||
        v.paused ||
        v.readyState < 3 ||
        rebufferCountRef.current > 0
      ) {
        return;
      }
      const currentRes = activeQualityObj?.resolution ?? 0;
      if (currentRes <= 0) return;
      const ceiling = Math.min(effectiveMaxAutoResolution ?? 720, autoMaxResCeilingRef.current);
      if (currentRes >= ceiling) return;

      const now = Date.now();
      if (autoSteadyPlaySinceRef.current === null) {
        autoSteadyPlaySinceRef.current = now;
        return;
      }
      // Wait for at least 18s of uninterrupted steady playback (and 15s buffered ahead) before upgrading one tier
      const steadyMs = now - autoSteadyPlaySinceRef.current;
      const bufferedAhead =
        v.buffered.length > 0 ? v.buffered.end(v.buffered.length - 1) - v.currentTime : 0;
      if (steadyMs < 18_000 || bufferedAhead < 15) return;

      const higher = selectNextHigherMp4Quality(qualitySources, currentRes, readNetworkHint(), ceiling);
      if (!higher || higher.url === activeSrc) return;

      if (Number.isFinite(v.currentTime) && v.currentTime > 1) {
        lastKnownTimeRef.current = v.currentTime;
      }
      autoSteadyPlaySinceRef.current = now;
      setAutoStepDownUrl(higher.url);
    },
    [dataSaverActive, selectedExternalQualityUrl, previewLeft, qualitySources, activeQualityObj?.resolution, effectiveMaxAutoResolution, activeSrc],
  );

  // Track online/offline state and show a helpful slow-buffering status after 3.5s
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncOnline = () => setIsOffline(navigator.onLine === false);
    syncOnline();
    window.addEventListener("online", syncOnline);
    window.addEventListener("offline", syncOnline);
    return () => {
      window.removeEventListener("online", syncOnline);
      window.removeEventListener("offline", syncOnline);
    };
  }, []);

  const effectiveMaxAutoResolutionRef = useRef(effectiveMaxAutoResolution);
  effectiveMaxAutoResolutionRef.current = effectiveMaxAutoResolution;

  // Adjust auto resolution ceiling when Data-Saver toggles without resetting active audio/fallback state
  useEffect(() => {
    autoMaxResCeilingRef.current = effectiveMaxAutoResolution ?? 720;
    autoSteadyPlaySinceRef.current = null;
  }, [effectiveMaxAutoResolution]);

  useEffect(() => {
    setFallbackIndex(-1);
    setSelectedExternalQualityUrl(null);
    setAutoStepDownUrl(null);
    setStatusMessage(null);
    setSlowBuffering(false);
    autoMaxResCeilingRef.current = effectiveMaxAutoResolutionRef.current ?? 720;
    autoSteadyPlaySinceRef.current = null;
    setActiveAltAudioId(null);
    setSelectedAudioTrack("primary");
    setAudioTracks([]);
    setAudioLostBanner(false);
    setAudioRecovering(false);
    setAutoplayMuted(false);
    autoplayBlockedRef.current = false;
    setAutoplayBlocked(false);
    window.clearTimeout(sourceRefreshTimer.current);
    setAutoHlsHeight(null);
    reportedFailureKeysRef.current.clear();
    if (!isLive) {
      hasFirstFrameRef.current = false;
    }
    sourceExpiredTriggeredRef.current = false;
    lastPauseWasUserRef.current = false;
    sourceChangingRef.current = false;
    autoPlayRetryCountRef.current = 0;
    lastPlayEventAtRef.current = 0;
    rapidPauseTimestampsRef.current = [];
    audioRecoveryAttemptsRef.current = 0;
    audioBaselineRef.current = null;
    peakAudioBytesRef.current = 0;
    startupReportedRef.current = false;
    rebufferCountRef.current = 0;
    rebufferDurationMsRef.current = 0;
    rebufferStartedAtRef.current = null;
    playerInitMsRef.current = undefined;
  }, [src, isLive, maxAutoResolution]);

  const full = nativeFull || iosVideoFull || pseudoFull;
  const isFreePreview = previewLeft !== null;
  const locked = previewLeft !== null && previewLeft <= 0;
  const actuallyPlaying = playing && !loading && !ended && !locked;

  useEffect(() => {
    window.clearTimeout(slowBufferingTimerRef.current);
    if (!loading || error || locked || autoplayBlocked) {
      setSlowBuffering(false);
      return;
    }
    slowBufferingTimerRef.current = window.setTimeout(() => {
      setSlowBuffering(true);
    }, 3_500);
    return () => {
      window.clearTimeout(slowBufferingTimerRef.current);
    };
  }, [loading, error, locked, autoplayBlocked, activeSrc, reloadNonce]);

  // Keep Web Audio boost gain/limiter synchronized when boost changes or playback starts
  useEffect(() => {
    if (!video.current || locked) return;
    void syncVideoAudioBoost(video.current, audioBoost, { canUseWebAudio: canUseWebAudioBoost });
  }, [audioBoost, canUseWebAudioBoost, activeSrc, locked, playing]);
  // Keep Play/Pause icon steady during brief rebuffering so it doesn't flicker Play <-> Pause
  const uiPlaying =
    !locked &&
    !ended &&
    !error &&
    !autoplayBlocked &&
    (playing || (loading && wantsToPlayRef.current && !lastPauseWasUserRef.current));

  // Track the furthest position naturally reached so free users cannot seek forward past unwatched content.
  // Kept in a ref so preview.remaining updates NEVER trigger unnecessary player reloads.
  const clampedStartAt = isFreePreview
    ? Math.max(0, Math.min(startAt, Math.max(0, FREE_PREVIEW_SECONDS - (preview?.remaining ?? FREE_PREVIEW_SECONDS))))
    : startAt;
  const initialStartAtRef = useRef(clampedStartAt);
  initialStartAtRef.current = clampedStartAt;
  const maxWatchedRef = useRef(clampedStartAt);

  // If resuming an already-qualified saved title (>= 10s), show brief "Resuming from MM:SS" note with Start over.
  // Also pre-seed activeWatchedSecondsRef so continued watching saves every 10s immediately.
  useEffect(() => {
    const key = watchHistoryMeta?.itemKey ?? activeSrc;
    if (clampedStartAt >= MIN_WATCH_HISTORY_SECONDS) {
      activeWatchedSecondsRef.current = Math.max(
        activeWatchedSecondsRef.current,
        MIN_WATCH_HISTORY_SECONDS,
      );
    }
    if (clampedStartAt >= 10 && !isLive && resumeBannerShownForRef.current !== key) {
      resumeBannerShownForRef.current = key;
      setResumeBannerSec(Math.floor(clampedStartAt));
      const t = window.setTimeout(() => {
        setResumeBannerSec(null);
      }, 9_000);
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [activeSrc, clampedStartAt, isLive, watchHistoryMeta?.itemKey]);

  const beatRef = useRef(preview?.beat);
  beatRef.current = preview?.beat;
  const isActuallyPlayingRef = useRef(false);
  isActuallyPlayingRef.current = actuallyPlaying;
  const isFreePreviewRef = useRef(isFreePreview);
  isFreePreviewRef.current = isFreePreview;
  const showUiRef = useRef(showUi);
  showUiRef.current = showUi;
  const lastUiTimeUpdateRef = useRef(0);
  const lastBufferedRef = useRef(0);

  // Sync displayed playback clock immediately whenever player controls are revealed
  useEffect(() => {
    if (!showUi) return;
    const v = video.current;
    if (!v) return;
    setTime(v.currentTime);
    if (v.buffered.length) {
      const end = v.buffered.end(v.buffered.length - 1);
      lastBufferedRef.current = end;
      setBuffered(end);
    }
  }, [showUi]);

  // Lock page scroll while the player is mounted or in fullscreen/pseudo-fullscreen so mobile pages never scroll behind it
  useEffect(() => {
    if (typeof document === "undefined") return;
    const html = document.documentElement;
    if (full) {
      savedScrollYRef.current = window.scrollY;
      html.setAttribute("data-player-fullscreen", "true");
    } else {
      html.removeAttribute("data-player-fullscreen");
    }
    return () => {
      html.removeAttribute("data-player-fullscreen");
    };
  }, [full]);

  // Omit Referer header on direct CDN <video> Range requests while VideoPlayer is active
  // (browsers ignore referrerpolicy on <video> and read the document's <meta name="referrer">).
  // IMPORTANT: Never call .remove() on React/TanStack Router <HeadContent /> <meta> elements,
  // or React crashes with `Cannot read properties of null (reading 'removeChild')` on route exit.
  // Appending our own tagged <meta> at the end of document.head takes precedence per the HTML spec.
  useEffect(() => {
    if (typeof document === "undefined" || !document.head) return;
    const nonOwnedMetas = Array.from(
      document.head.querySelectorAll('meta[name="referrer"]:not([data-ms-player-referrer])'),
    );
    const prevContent =
      nonOwnedMetas[nonOwnedMetas.length - 1]?.getAttribute("content") ??
      "strict-origin-when-cross-origin";

    const owned = document.head.querySelectorAll('meta[data-ms-player-referrer="true"]');
    for (const el of owned) el.remove();

    const fresh = document.createElement("meta");
    fresh.name = "referrer";
    fresh.content = "no-referrer";
    fresh.setAttribute("data-ms-player-referrer", "true");
    document.head.appendChild(fresh);

    return () => {
      if (fresh.parentNode) {
        fresh.content = prevContent;
        fresh.parentNode.removeChild(fresh);
      }
    };
  }, []);

  // Track visualViewport dimensions cleanly across portrait <-> landscape rotations without interrupting playback
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncViewport = () => {
      const vv = window.visualViewport;
      const w = Math.round(vv?.width ?? window.innerWidth);
      const h = Math.round(vv?.height ?? window.innerHeight);
      setViewportSize({ w, h });
    };
    syncViewport();
    const vv = window.visualViewport;
    window.addEventListener("resize", syncViewport, { passive: true });
    window.addEventListener("orientationchange", syncViewport, { passive: true });
    vv?.addEventListener("resize", syncViewport, { passive: true });
    return () => {
      window.removeEventListener("resize", syncViewport);
      window.removeEventListener("orientationchange", syncViewport);
      vv?.removeEventListener("resize", syncViewport);
    };
  }, []);

  // Keep Supabase access token available synchronously for keepalive pagehide/unload flushes and failure reports
  useEffect(() => {
    let active = true;
    supabase.auth.getSession().then(({ data }) => {
      if (active) accessTokenRef.current = data.session?.access_token ?? null;
    });
    const { data: subListener } = supabase.auth.onAuthStateChange((_ev, session) => {
      accessTokenRef.current = session?.access_token ?? null;
    });
    return () => {
      active = false;
      subListener.subscription.unsubscribe();
    };
  }, []);

  // Keep metadata in a ref so parent re-renders passing fresh object literals (e.g. downloadTarget)
  // NEVER change reportPlaybackFailureToServer's identity or re-run the <video> source-attachment effect.
  const failureReportMetaRef = useRef({ downloadTarget, externalMovieId, movieId, title });
  failureReportMetaRef.current = { downloadTarget, externalMovieId, movieId, title };

  // Non-blocking playback failure reporter for Admin Streaming Dashboard diagnostics
  const reportPlaybackFailureToServer = useCallback(
    (failedUrl: string, errorCode: string, errorMessage: string) => {
      if (typeof window === "undefined" || !failedUrl) return;
      const dedupeKey = `${failedUrl}|${errorCode}`;
      if (reportedFailureKeysRef.current.has(dedupeKey)) return;
      reportedFailureKeysRef.current.add(dedupeKey);

      const token = accessTokenRef.current;
      if (!token) return;
      const net = readNetworkHint();
      const isMobileUa =
        typeof navigator !== "undefined" && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
      const pos = Math.max(0, Math.floor(video.current?.currentTime ?? lastKnownTimeRef.current ?? 0));
      const meta = failureReportMetaRef.current;

      void fetch("/api/movies/playback-failure", {
        method: "POST",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          movieId: meta.movieId ?? (meta.downloadTarget && "movieId" in meta.downloadTarget ? meta.downloadTarget.movieId : null),
          episodeId: meta.downloadTarget && "episodeId" in meta.downloadTarget ? meta.downloadTarget.episodeId : null,
          externalMovieId: meta.externalMovieId ?? null,
          title: meta.title,
          playbackUrl: failedUrl,
          provider: telemetryCtxRef.current?.provider ?? "direct",
          errorCode,
          errorMessage,
          networkType: net.effectiveType ?? "unknown",
          platform: isMobileUa ? "mobile_web" : "web",
          positionSeconds: pos,
        }),
      }).catch(() => {});
    },
    [],
  );

  const applyServerBeat = useCallback((res: { remaining: number; unlimited: boolean }) => {
    if (res.unlimited) {
      setPreviewLeft(null);
      return;
    }
    const serverRemaining = Math.max(0, Math.floor(res.remaining));
    setPreviewLeft((prev) => {
      if (prev === null) return null;
      if (serverRemaining <= 0) return 0;
      return Math.min(prev, serverRemaining);
    });
  }, []);

  // Free preview: countdown starts ONLY when actual video playback begins (not while buffering),
  // ticks locally each second, and syncs with the server every 5 seconds.
  useEffect(() => {
    if (!isFreePreview || !actuallyPlaying) return;
    beatRef.current?.("start").then(applyServerBeat).catch(() => {});

    const tick = window.setInterval(() => {
      setPreviewLeft((l) => (l === null ? null : Math.max(0, l - 1)));
    }, 1000);

    const sync = window.setInterval(() => {
      beatRef.current?.("tick").then(applyServerBeat).catch(() => {});
    }, 5000);

    return () => {
      window.clearInterval(tick);
      window.clearInterval(sync);
      beatRef.current?.("pause").then(applyServerBeat).catch(() => {});
    };
  }, [actuallyPlaying, isFreePreview, applyServerBeat]);

  // Persist elapsed preview seconds immediately if the user refreshes, switches tabs, or closes the browser
  useEffect(() => {
    if (!isFreePreview) return;
    const flushKeepalive = () => {
      if (!isFreePreviewRef.current || !isActuallyPlayingRef.current) return;
      const token = accessTokenRef.current;
      if (!token) return;
      void fetch("/api/preview/beat", {
        method: "POST",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ action: "pause" }),
      }).catch(() => {});
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushKeepalive();
    };

    window.addEventListener("pagehide", flushKeepalive);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flushKeepalive);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isFreePreview]);

  const exitAllFullscreen = useCallback(async () => {
    const doc = document as FullscreenDocument;
    const v = video.current as WebKitVideoElement | null;
    try {
      if (doc.fullscreenElement && doc.exitFullscreen) {
        await doc.exitFullscreen();
      } else if (doc.webkitFullscreenElement && doc.webkitExitFullscreen) {
        await doc.webkitExitFullscreen();
      }
    } catch {
      // Ignore native exit errors
    }
    try {
      if (v?.webkitDisplayingFullscreen && typeof v.webkitExitFullscreen === "function") {
        v.webkitExitFullscreen();
      }
    } catch {
      // Ignore iOS WebKit exit errors
    }
    try {
      const orientation = screen.orientation as LockableOrientation | undefined;
      orientation?.unlock?.();
    } catch {
      // Orientation unlock unsupported on this browser
    }
    setNativeFull(false);
    setIosVideoFull(false);
    setPseudoFull(false);
    if (savedScrollYRef.current > 0) {
      window.scrollTo({ top: savedScrollYRef.current, behavior: "instant" as ScrollBehavior });
      savedScrollYRef.current = 0;
    }
  }, []);

  // Immediately pause, exit fullscreen (standard + iOS WebKit + pseudo), and detach media once the 2-minute free limit is reached
  useEffect(() => {
    if (!locked) return;
    const v = video.current;
    if (v) {
      v.pause();
      v.removeAttribute("src");
      v.load();
    }
    if (hlsRef.current) {
      hlsRef.current.stopLoad();
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    setPlaying(false);
    setLoading(false);
    setShowUi(true);
    void exitAllFullscreen();
  }, [locked, exitAllFullscreen]);

  // Sync native HTML5 audioTracks (Safari / WebKit) into state and make sure a track is enabled
  const syncNativeAudioTracks = useCallback((v: HTMLVideoElement | null) => {
    if (!v || hlsRef.current) return;
    const mediaEl = v as AudioMetricsVideoElement;
    ensureNativeAudioTrackEnabled(mediaEl);
    const nativeList = mediaEl.audioTracks;
    if (!nativeList || nativeList.length <= 1) return;
    const opts: AudioTrackOption[] = [];
    let activeIdx = 0;
    for (let i = 0; i < nativeList.length; i++) {
      const tr = nativeList[i];
      if (!tr) continue;
      if (tr.enabled) activeIdx = i;
      opts.push({
        id: `native-${i}`,
        label: tr.label || tr.language || `Audio Track ${i + 1}`,
      });
    }
    setAudioTracks(opts);
    setSelectedAudioTrack(`native-${activeIdx}`);
  }, []);

  // Attempt unmuted playback first; if blocked by browser autoplay policy, start muted with a clear unmute button
  const failPlayback = useCallback(
    (errCode: string, userMessage: string) => {
      window.clearTimeout(stallTimer.current);
      window.clearTimeout(retryTimer.current);
      window.clearTimeout(sourceRefreshTimer.current);
      window.clearTimeout(bufferingDelayTimer.current);
      window.clearTimeout(networkStallTimer.current);
      window.clearTimeout(persistentStallTimer.current);
      window.clearTimeout(longBufferingTimer.current);
      logPlaybackStage({
        stage: "playback_failed",
        startedAtPerf: loadStartPerfRef.current,
        src: activeSrc,
        video: video.current,
        level: "error",
        detail: { errCode, message: userMessage },
      });
      reportPlaybackMetric({
        kind: "error",
        provider: telemetryCtxRef.current?.provider ?? "unknown",
        format: /\.m3u8($|\?)/i.test(activeSrc) ? "hls" : "mp4",
        streamFetchMs: telemetryCtxRef.current?.streamFetchMs,
        playerInitMs: playerInitMsRef.current,
        rebufferCount: rebufferCountRef.current,
        rebufferDurationMs: rebufferDurationMsRef.current,
        resolution: activeResolutionRef.current,
        errorCode: errCode,
      });
      setLoading(false);
      setStatusMessage(null);
      setSlowBuffering(false);
      setError(userMessage);
    },
    [activeSrc],
  );

  const requestSourceRefresh = useCallback(
    (reason: string, fallbackErrorMessage: string): boolean => {
      if (!onSourceExpired || sourceExpiredTriggeredRef.current) return false;
      sourceExpiredTriggeredRef.current = true;
      setStatusMessage("Refreshing stream link…");
      setLoading(true);
      logPlaybackStage({
        stage: "source_refresh",
        startedAtPerf: loadStartPerfRef.current,
        src: activeSrc,
        video: video.current,
        detail: { reason },
      });
      window.clearTimeout(sourceRefreshTimer.current);
      sourceRefreshTimer.current = window.setTimeout(() => {
        if (!hasFirstFrameRef.current || !video.current || video.current.readyState < 2) {
          failPlayback("source_refresh_timeout", fallbackErrorMessage);
        }
      }, 14_000);
      void Promise.resolve(onSourceExpired())
        .then((accepted) => {
          if (accepted === false) {
            window.clearTimeout(sourceRefreshTimer.current);
            failPlayback("source_refresh_exhausted", fallbackErrorMessage);
          }
        })
        .catch(() => {
          window.clearTimeout(sourceRefreshTimer.current);
          failPlayback("source_refresh_failed", fallbackErrorMessage);
        });
      return true;
    },
    [activeSrc, failPlayback, onSourceExpired],
  );

  const attemptPlayWithAudio = useCallback(
    (v: HTMLVideoElement, trigger = "initial") => {
      const isExplicitUserTrigger = trigger === "user_tap_play";
      if (!isExplicitUserTrigger) {
        if (lastPauseWasUserRef.current || autoplayBlockedRef.current || !wantsToPlayRef.current) {
          return;
        }
      } else {
        lastPauseWasUserRef.current = false;
        autoPlayRetryCountRef.current = 0;
        rapidPauseTimestampsRef.current = [];
      }

      const nowMs = Date.now();
      const inFlightAgeMs = nowMs - playAttemptStartedAtRef.current;
      // Never allow an earlier pending readyState===0 play() promise to block playback
      // once media frames are ready (readyState >= 2) or after 1.5s.
      if (playAttemptInFlightRef.current && v.readyState < 2 && inFlightAgeMs < 1_500) {
        return;
      }
      // Cap only repeated failed automatic play() rejections (never normal readiness events
      // like loadedmetadata/loadeddata/canplay/seeked) so a broken stream can't loop forever.
      if (!isExplicitUserTrigger && autoPlayRetryCountRef.current >= 3) {
        wantsToPlayRef.current = false;
        autoplayBlockedRef.current = true;
        setAutoplayBlocked(true);
        setLoading(false);
        setShowUi(true);
        return;
      }
      const seq = ++playAttemptSeqRef.current;
      const desiredVolume = volumeRef.current > 0 ? volumeRef.current : 1;
      v.volume = desiredVolume;
      v.muted = mutedRef.current;
      logPlaybackStage({
        stage: "play_attempt",
        startedAtPerf: loadStartPerfRef.current,
        src: activeSrc,
        video: v,
        detail: { trigger, muted: v.muted },
      });
      const playPromise = v.play();
      if (!playPromise || typeof playPromise.then !== "function") return;
      playAttemptInFlightRef.current = true;
      playAttemptStartedAtRef.current = nowMs;
      playPromise
        .then(() => {
          if (seq === playAttemptSeqRef.current) {
            playAttemptInFlightRef.current = false;
          }
          autoPlayRetryCountRef.current = 0;
          autoplayBlockedRef.current = false;
          setAutoplayBlocked(false);
          logPlaybackStage({
            stage: "play_resolved",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: v,
            detail: { trigger, muted: v.muted },
          });
        })
        .catch((err: unknown) => {
          const name = err instanceof Error ? err.name : "UnknownPlayError";
          const msg = err instanceof Error ? err.message : String(err);
          logPlaybackStage({
            stage: "play_rejected",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: v,
            detail: { trigger, name, message: msg, muted: v.muted },
          });
          if (seq !== playAttemptSeqRef.current) return;
          if (name === "NotAllowedError") {
            if (!v.muted) {
              v.muted = true;
              mutedRef.current = true;
              setMuted(true);
              setAutoplayMuted(true);
              const mutedAttempt = v.play();
              if (mutedAttempt && typeof mutedAttempt.then === "function") {
                mutedAttempt
                  .then(() => {
                    if (seq === playAttemptSeqRef.current) {
                      playAttemptInFlightRef.current = false;
                    }
                    autoPlayRetryCountRef.current = 0;
                    autoplayBlockedRef.current = false;
                    setAutoplayBlocked(false);
                    logPlaybackStage({
                      stage: "play_resolved",
                      startedAtPerf: loadStartPerfRef.current,
                      src: activeSrc,
                      video: v,
                      detail: { trigger: `${trigger}_muted_fallback`, muted: true },
                    });
                  })
                  .catch((mutedErr: unknown) => {
                    if (seq === playAttemptSeqRef.current) {
                      playAttemptInFlightRef.current = false;
                    }
                    const mutedName = mutedErr instanceof Error ? mutedErr.name : "UnknownPlayError";
                    logPlaybackStage({
                      stage: "play_rejected",
                      startedAtPerf: loadStartPerfRef.current,
                      src: activeSrc,
                      video: v,
                      detail: { trigger: `${trigger}_muted_fallback`, name: mutedName, muted: true },
                    });
                    if (mutedName === "NotAllowedError") {
                      v.muted = false;
                      mutedRef.current = false;
                      setMuted(false);
                      setAutoplayMuted(false);
                      autoplayBlockedRef.current = true;
                      setAutoplayBlocked(true);
                      wantsToPlayRef.current = false;
                      logPlaybackStage({
                        stage: "autoplay_blocked",
                        startedAtPerf: loadStartPerfRef.current,
                        src: activeSrc,
                        video: v,
                        level: "warn",
                        detail: { trigger: `${trigger}_muted_fallback` },
                      });
                      if (v.readyState >= 1) {
                        window.clearTimeout(stallTimer.current);
                        setLoading(false);
                        setShowUi(true);
                      }
                    }
                  });
                return;
              }
            }
            playAttemptInFlightRef.current = false;
            setAutoplayMuted(false);
            autoplayBlockedRef.current = true;
            setAutoplayBlocked(true);
            wantsToPlayRef.current = false;
            logPlaybackStage({
              stage: "autoplay_blocked",
              startedAtPerf: loadStartPerfRef.current,
              src: activeSrc,
              video: v,
              level: "warn",
              detail: { trigger },
            });
            if (v.readyState >= 1) {
              window.clearTimeout(stallTimer.current);
              setLoading(false);
              setShowUi(true);
            }
            return;
          }
          playAttemptInFlightRef.current = false;
          if (!isExplicitUserTrigger && name !== "AbortError") {
            autoPlayRetryCountRef.current += 1;
          }
        });
    },
    [activeSrc],
  );

  // Store callback/array references in refs so parent re-renders NEVER tear down or reload <video>
  const orderedFallbacksRef = useRef(orderedFallbacks);
  orderedFallbacksRef.current = orderedFallbacks;
  const attemptPlayWithAudioRef = useRef(attemptPlayWithAudio);
  attemptPlayWithAudioRef.current = attemptPlayWithAudio;
  const syncNativeAudioTracksRef = useRef(syncNativeAudioTracks);
  syncNativeAudioTracksRef.current = syncNativeAudioTracks;
  const reportPlaybackFailureRef = useRef(reportPlaybackFailureToServer);
  reportPlaybackFailureRef.current = reportPlaybackFailureToServer;
  const failPlaybackRef = useRef(failPlayback);
  failPlaybackRef.current = failPlayback;
  const requestSourceRefreshRef = useRef(requestSourceRefresh);
  requestSourceRefreshRef.current = requestSourceRefresh;

  // Load source with preloaded hls.js, fast ABR startup, automatic fallbackUrl failover, and resilient audio recovery
  useEffect(() => {
    if (locked) return;
    const v = video.current;
    if (!v) return;

    let cancelled = false;
    window.clearTimeout(retryTimer.current);
    window.clearTimeout(stallTimer.current);
    window.clearTimeout(sourceRefreshTimer.current);
    window.clearTimeout(bufferingDelayTimer.current);
    window.clearTimeout(networkStallTimer.current);
    sourceChangingRef.current = false;
    playAttemptInFlightRef.current = false;
    autoplayBlockedRef.current = false;
    autoPlayRetryCountRef.current = 0;
    rapidPauseTimestampsRef.current = [];
    lastPlayEventAtRef.current = 0;
    setAutoplayBlocked(false);
    setError(null);
    setLoading(true);
    setAudioLostBanner(false);
    wantsToPlayRef.current = !lastPauseWasUserRef.current;
    mp4RetryCountRef.current = 0;
    hlsAudioSwapAttemptedRef.current = false;
    audioBaselineRef.current = null;
    peakAudioBytesRef.current = 0;
    loadStartPerfRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
    playerInitMsRef.current = undefined;

    // Ensure audio settings are explicitly applied on every source load/recovery
    v.volume = volumeRef.current > 0 ? volumeRef.current : 1;
    v.muted = mutedRef.current;

    // Ensure our own <meta name="referrer" content="no-referrer"> is at the end of document.head
    // before attaching a direct CDN URL to <video src>, without ever removing React-managed <meta> nodes.
    if (typeof document !== "undefined" && document.head && /^https:\/\//i.test(activeSrc)) {
      const allRefs = document.head.querySelectorAll('meta[name="referrer"]');
      const lastRef = allRefs[allRefs.length - 1];
      if (lastRef?.getAttribute("content") !== "no-referrer") {
        const owned = document.head.querySelectorAll('meta[data-ms-player-referrer="true"]');
        for (const el of owned) el.remove();
        const meta = document.createElement("meta");
        meta.name = "referrer";
        meta.content = "no-referrer";
        meta.setAttribute("data-ms-player-referrer", "true");
        document.head.appendChild(meta);
      }
    }

    const isHls = /\.m3u8($|\?)/i.test(activeSrc);
    preconnectMediaOrigin(activeSrc, { cors: isHls });

    const startTarget = initialStartAtRef.current;
    const resumeTarget = lastKnownTimeRef.current > 5 ? lastKnownTimeRef.current : startTarget;
    maxWatchedRef.current = Math.max(maxWatchedRef.current, startTarget);

    const nativeHlsSupported = isHls && Boolean(v.canPlayType("application/vnd.apple.mpegurl"));
    const nextFallbackIdx = fallbackIndex + 1;
    const hasMoreFallbacks = () => !activeAltAudioId && nextFallbackIdx < orderedFallbacksRef.current.length;

    // Post-metadata first-frame watchdog: prevents the exact "duration appeared (e.g. 1:38:44)
    // but video never plays" freeze when initial media frames stall or play() never progressed past HAVE_METADATA.
    const armFirstFrameWatchdog = () => {
      window.clearTimeout(stallTimer.current);
      if (cancelled || hasFirstFrameRef.current || autoplayBlockedRef.current) return;
      stallTimer.current = window.setTimeout(() => {
        const cur = video.current;
        if (cancelled || !cur || hasFirstFrameRef.current) return;
        logPlaybackStage({
          stage: "first_frame_watchdog",
          startedAtPerf: loadStartPerfRef.current,
          src: activeSrc,
          video: cur,
          detail: {
            fallbackIndex,
            fallbacksTotal: orderedFallbacksRef.current.length,
            autoplayBlocked: autoplayBlockedRef.current,
            wantsToPlay: wantsToPlayRef.current,
          },
        });
        if (cur.readyState >= 2) {
          if (cur.paused && wantsToPlayRef.current && !autoplayBlockedRef.current) {
            attemptPlayWithAudioRef.current(cur, "first_frame_watchdog");
          }
          hasFirstFrameRef.current = true;
          setLoading(false);
          return;
        }
        if (autoplayBlockedRef.current) {
          setLoading(false);
          setShowUi(true);
          return;
        }
        if (hasMoreFallbacks()) {
          logPlaybackStage({
            stage: "failover",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: cur,
            detail: { reason: "post_metadata_first_frame_timeout", nextFallbackIdx },
          });
          reportPlaybackFailureRef.current(
            activeSrc,
            "first_frame_timeout",
            "Video metadata loaded but initial frames stalled; failing over to backup source.",
          );
          setStatusMessage("Trying backup server…");
          setFallbackIndex(nextFallbackIdx);
          return;
        }
        if (
          requestSourceRefreshRef.current(
            "post_metadata_first_frame_timeout",
            "Video loaded metadata but couldn't buffer initial frames. Check your connection and try again.",
          )
        ) {
          return;
        }
        failPlaybackRef.current(
          "first_frame_timeout",
          "Video loaded metadata but couldn't buffer initial frames. Check your connection and try again.",
        );
      }, hasMoreFallbacks() ? 7_000 : 10_000);
    };

    const seek = () => {
      window.clearTimeout(stallTimer.current);
      if (playerInitMsRef.current === undefined) {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        playerInitMsRef.current = Math.max(0, Math.round(now - loadStartPerfRef.current));
      }
      syncNativeAudioTracksRef.current(v);
      const safeResumeTarget =
        Number.isFinite(v.duration) && v.duration > 10 && resumeTarget >= v.duration - 5
          ? 0
          : resumeTarget;
      if (safeResumeTarget > 5 && (!isFreePreviewRef.current || safeResumeTarget <= maxWatchedRef.current + 1)) {
        try {
          v.currentTime = safeResumeTarget;
        } catch {
          // Ignore seek errors before media is seekable
        }
      }
      if (autoplayBlockedRef.current) {
        setLoading(false);
        setShowUi(true);
        return;
      }
      // Critical recovery: if the initial play() at readyState===0 failed transiently (e.g. AbortError
      // while the browser sought to the EOF moov atom), retry play() now that metadata is ready so
      // Safari/Chrome immediately begin streaming and playing mdat frames.
      if (v.paused && wantsToPlayRef.current) {
        attemptPlayWithAudioRef.current(v, "loadedmetadata");
      }
      if (v.readyState < 2 && !hasFirstFrameRef.current) {
        armFirstFrameWatchdog();
      }
    };

    // Track whether the CDN is actively delivering bytes (e.g. downloading an EOF `moov` atom on a
    // 1–3 GB non-faststart MP4). Fail over fast at 6s when ZERO bytes arrive (dead/blocked host),
    // allow up to 15s when bytes are actively streaming, and ALWAYS run a terminal watchdog even on
    // the final/only source so playback can never hang indefinitely.
    let receivedProgress = false;
    const markStartupProgress = () => {
      receivedProgress = true;
    };
    v.addEventListener("progress", markStartupProgress);

    const handleStartupTimeout = (reason: string, message: string) => {
      if (cancelled || !video.current || hasFirstFrameRef.current || video.current.readyState >= 2) {
        return;
      }
      if (hasMoreFallbacks()) {
        logPlaybackStage({
          stage: "failover",
          startedAtPerf: loadStartPerfRef.current,
          src: activeSrc,
          video: video.current,
          detail: { reason, nextFallbackIdx },
        });
        reportPlaybackFailureRef.current(activeSrc, reason, message);
        setStatusMessage("Trying backup server…");
        setFallbackIndex(nextFallbackIdx);
        return;
      }
      reportPlaybackFailureRef.current(activeSrc, reason, message);
      if (
        requestSourceRefreshRef.current(
          reason,
          "The video stream took too long to respond. Tap Retry playback to try again.",
        )
      ) {
        return;
      }
      failPlaybackRef.current(
        reason,
        "The video stream took too long to respond. Tap Retry playback to try again.",
      );
    };

    const initialStartupTimeoutMs = hasMoreFallbacks() ? 4_000 : 8_000;
    stallTimer.current = window.setTimeout(() => {
      if (cancelled || !video.current || hasFirstFrameRef.current || video.current.readyState >= 2) {
        return;
      }
      if (video.current.readyState >= 1) {
        // Metadata arrived already; arm the post-metadata first-frame watchdog if needed
        armFirstFrameWatchdog();
        return;
      }
      // Only treat as actively downloading when bytes have actually arrived (progress event or
      // buffered ranges). Do NOT use networkState === NETWORK_LOADING because a hung/blocked
      // socket stays NETWORK_LOADING with 0 bytes received and would delay failover unnecessarily.
      const activelyDownloading = receivedProgress || video.current.buffered.length > 0;
      if ((activelyDownloading && !isHls) || !hasMoreFallbacks()) {
        stallTimer.current = window.setTimeout(() => {
          if (cancelled || !video.current || hasFirstFrameRef.current || video.current.readyState >= 2) {
            return;
          }
          if (video.current.readyState >= 1) {
            armFirstFrameWatchdog();
            return;
          }
          handleStartupTimeout(
            "startup_timeout",
            "Stream took too long to deliver video metadata.",
          );
        }, activelyDownloading && !isHls ? 12_000 : 10_000);
        return;
      }
      handleStartupTimeout(
        "startup_timeout",
        "CDN failed to deliver bytes within 4 seconds; failing over to authorized backup source.",
      );
    }, initialStartupTimeoutMs);

    if (isHls && !nativeHlsSupported) {
      let localHls: Hls | null = null;
      let networkRetries = 0;
      let mediaRetries = 0;
      let nonFatalAudioRecoveries = 0;

      void preloadHlsLibrary()
        .then((HlsLib) => {
          if (cancelled || !video.current) return;
          if (!HlsLib.isSupported()) {
            v.preload = "auto";
            v.src = activeSrc;
            v.addEventListener("loadedmetadata", seek, { once: true });
            attemptPlayWithAudioRef.current(v, "hls_fallback");
            return;
          }

          const constrained = isConstrainedConnection();
          const hls = new HlsLib({
            enableWorker: true,
            lowLatencyMode: isLive,
            startLevel: -1,
            capLevelToPlayerSize: true,
            startFragPrefetch: true,
            progressive: true,
            testBandwidth: false,
            // Always begin on the lowest rendition (e.g. 360p) for instant first frame,
            // then let ABR automatically scale up once real throughput is measured.
            abrEwmaDefaultEstimate: 120_000,
            abrEwmaFastLive: 3,
            abrEwmaSlowLive: 9,
            abrBandWidthFactor: 0.9,
            abrBandWidthUpFactor: 0.7,
            maxBufferHole: 0.5,
            nudgeMaxRetry: 5,
            maxBufferLength: constrained ? 12 : 20,
            maxMaxBufferLength: constrained ? 24 : 36,
            backBufferLength: 20,
            manifestLoadingMaxRetry: 3,
            levelLoadingMaxRetry: 4,
            levelLoadingTimeOut: 15_000,
            levelLoadingRetryDelay: 800,
            fragLoadingMaxRetry: 4,
            fragLoadingTimeOut: 20_000,
          });
          localHls = hls;
          hlsRef.current = hls;
          hls.loadSource(activeSrc);
          hls.attachMedia(v);

          hls.on(HlsLib.Events.MANIFEST_PARSED, (_e, d) => {
            window.clearTimeout(stallTimer.current);
            // Force the very first segment to use the lowest available rendition while keeping ABR enabled
            if (Array.isArray(d.levels) && d.levels.length > 0) {
              let lowestIdx = 0;
              let lowestScore = Number.MAX_SAFE_INTEGER;
              for (let i = 0; i < d.levels.length; i++) {
                const lvl = d.levels[i]!;
                const score = lvl.height > 0 ? lvl.height * 10_000_000 + (lvl.bitrate || 0) : lvl.bitrate || Number.MAX_SAFE_INTEGER;
                if (score < lowestScore) {
                  lowestScore = score;
                  lowestIdx = i;
                }
              }
              hls.startLevel = lowestIdx;
              hls.nextAutoLevel = lowestIdx;
            }
            const lv = d.levels
              .map((l, i) => ({ index: i, height: l.height }))
              .filter((l) => l.height > 0)
              .sort((a, b) => b.height - a.height);
            const seen = new Set<number>();
            setLevels(lv.filter((l) => (seen.has(l.height) ? false : (seen.add(l.height), true))));
            if (Array.isArray(hls.audioTracks) && hls.audioTracks.length > 0) {
              const bestIdx = pickBestHlsAudioTrackIndex(hls.audioTracks, hls.audioTrack);
              if (bestIdx >= 0 && bestIdx !== hls.audioTrack) {
                hls.audioTrack = bestIdx;
              }
            }
            seek();
            attemptPlayWithAudioRef.current(v, "hls_manifest");
          });

          hls.on(HlsLib.Events.LEVEL_SWITCHED, (_e, d) => {
            const levelObj = hls.levels?.[d.level];
            if (levelObj?.height && levelObj.height > 0) {
              setAutoHlsHeight(levelObj.height);
              activeResolutionRef.current = levelObj.height;
            }
          });

          hls.on(HlsLib.Events.AUDIO_TRACKS_UPDATED, (_e, d) => {
            if (!Array.isArray(d.audioTracks) || d.audioTracks.length === 0) return;
            const bestIdx = pickBestHlsAudioTrackIndex(d.audioTracks, hls.audioTrack);
            if (bestIdx >= 0 && bestIdx !== hls.audioTrack) {
              hls.audioTrack = bestIdx;
            }
            setAudioTracks(
              d.audioTracks.map((t, i) => ({
                id: `hls-${i}`,
                label: t.name || t.lang || `Audio Track ${i + 1}`,
              })),
            );
            setSelectedAudioTrack(`hls-${Math.max(0, bestIdx >= 0 ? bestIdx : hls.audioTrack)}`);
          });

          hls.on(HlsLib.Events.AUDIO_TRACK_SWITCHED, (_e, d) => {
            if (typeof d.id === "number" && d.id >= 0) {
              setSelectedAudioTrack(`hls-${d.id}`);
              audioBaselineRef.current = null;
              setAudioLostBanner(false);
            }
          });

          hls.on(HlsLib.Events.SUBTITLE_TRACKS_UPDATED, (_e, d) => {
            setSubs((prev) => [
              ...prev.filter((s) => s.id.startsWith("vtt")),
              ...d.subtitleTracks.map((t, i) => ({ id: `hls-${i}`, label: t.name || t.lang || `Track ${i + 1}` })),
            ]);
          });

          hls.on(HlsLib.Events.ERROR, (_e, d) => {
            // Handle non-fatal audio track load/decode issues before they silently mute playback
            if (!d.fatal) {
              const details = String(d.details ?? "");
              const isAudioLoadError =
                details === HlsLib.ErrorDetails.AUDIO_TRACK_LOAD_ERROR ||
                details === HlsLib.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT;
              const isAudioBufferError =
                (details === HlsLib.ErrorDetails.BUFFER_APPEND_ERROR ||
                  details === HlsLib.ErrorDetails.FRAG_PARSING_ERROR) &&
                (d.parent === "audio" || /audio/i.test(String((d as { reason?: string }).reason ?? "")));

              if (isAudioLoadError && nonFatalAudioRecoveries < 2) {
                nonFatalAudioRecoveries++;
                if (Array.isArray(hls.audioTracks) && hls.audioTracks.length > 1) {
                  const nextIdx = (Math.max(0, hls.audioTrack) + 1) % hls.audioTracks.length;
                  hls.audioTrack = nextIdx;
                } else {
                  hls.startLoad();
                }
              } else if (isAudioBufferError && !hlsAudioSwapAttemptedRef.current && nonFatalAudioRecoveries < 2) {
                nonFatalAudioRecoveries++;
                hlsAudioSwapAttemptedRef.current = true;
                hls.swapAudioCodec();
                hls.recoverMediaError();
              }
              return;
            }
            if (d.type === HlsLib.ErrorTypes.NETWORK_ERROR && networkRetries < 3) {
              networkRetries++;
              setLoading(true);
              retryTimer.current = window.setTimeout(() => {
                if (!cancelled) hls.startLoad();
              }, computeRetryBackoffMs(networkRetries));
              return;
            }
            if (!activeAltAudioId && fallbackIndex + 1 < orderedFallbacksRef.current.length) {
              reportPlaybackFailureRef.current(
                activeSrc,
                String(d.details || d.type || "hls_fatal").slice(0, 64),
                "HLS stream fatal error; failing over to authorized backup CDN.",
              );
              setStatusMessage("Trying backup server…");
              setLoading(true);
              setFallbackIndex((idx) => idx + 1);
              return;
            }
            if (d.type === HlsLib.ErrorTypes.MEDIA_ERROR && mediaRetries < 2) {
              mediaRetries++;
              setLoading(true);
              // Second media recovery swaps audio codec (official hls.js fix for audio-decode failures)
              if (mediaRetries === 2 && !hlsAudioSwapAttemptedRef.current) {
                hlsAudioSwapAttemptedRef.current = true;
                hls.swapAudioCodec();
              }
              hls.recoverMediaError();
              return;
            }
            reportPlaybackMetric({
              kind: "error",
              provider: telemetryCtxRef.current?.provider ?? "unknown",
              format: "hls",
              streamFetchMs: telemetryCtxRef.current?.streamFetchMs,
              playerInitMs: playerInitMsRef.current,
              rebufferCount: rebufferCountRef.current,
              rebufferDurationMs: rebufferDurationMsRef.current,
              resolution: activeResolutionRef.current,
              errorCode: String(d.details || d.type || "hls_fatal").slice(0, 64),
            });
            setLoading(false);
            setError("Playback was interrupted. Check your connection and try again.");
          });
        })
        .catch(() => {
          if (!cancelled) {
            setLoading(false);
            setError("This video couldn't be loaded. Please try again.");
          }
        });

      return () => {
        cancelled = true;
        window.clearTimeout(retryTimer.current);
        window.clearTimeout(stallTimer.current);
        window.clearTimeout(bufferingDelayTimer.current);
        window.clearTimeout(networkStallTimer.current);
        window.clearTimeout(persistentStallTimer.current);
        window.clearTimeout(longBufferingTimer.current);
        v.removeEventListener("progress", markStartupProgress);
        if (localHls) localHls.destroy();
        if (hlsRef.current === localHls) hlsRef.current = null;
      };
    }

    // Native MP4 (progressive HTTP Range streaming) or Safari native HLS — zero hls.js download.
    // Use preload="auto" so the browser immediately pipelines initial playable frames right after
    // reading the container moov atom (critical for large non-faststart MP4s with EOF moov atoms).
    // Ensure crossOrigin attribute matches the resolved fetch mode before assigning src
    if (videoCrossOriginRef.current) {
      v.crossOrigin = videoCrossOriginRef.current;
    } else {
      v.removeAttribute("crossorigin");
    }
    v.preload = "auto";
    v.src = activeSrc;
    logPlaybackStage({
      stage: "source_attached",
      startedAtPerf: loadStartPerfRef.current,
      src: activeSrc,
      video: v,
      detail: {
        mode: nativeHlsSupported ? "native-hls" : "progressive-mp4",
        fallbackIndex,
        fallbacksTotal: orderedFallbacksRef.current.length,
        resumeTarget,
      },
    });
    v.addEventListener("loadedmetadata", seek, { once: true });
    attemptPlayWithAudioRef.current(v, "source_attached");
    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer.current);
      window.clearTimeout(stallTimer.current);
      window.clearTimeout(sourceRefreshTimer.current);
      window.clearTimeout(bufferingDelayTimer.current);
      window.clearTimeout(networkStallTimer.current);
      window.clearTimeout(persistentStallTimer.current);
      window.clearTimeout(longBufferingTimer.current);
      v.removeEventListener("progress", markStartupProgress);
      v.removeEventListener("loadedmetadata", seek);
      sourceChangingRef.current = true;
      v.removeAttribute("src");
      v.load();
    };
  }, [activeSrc, activeAltAudioId, fallbackIndex, isLive, locked, reloadNonce, videoCrossOrigin]);

  useEffect(() => {
    const externalList = (subtitleTracks ?? []).map((t) => ({ id: `ext-${t.id}`, label: t.label }));
    const singleList = subtitleUrl ? [{ id: "vtt-0", label: subtitleLabel || "Subtitles" }] : [];
    setSubs((prev) => [
      ...singleList,
      ...externalList,
      ...prev.filter((s) => s.id.startsWith("hls-")),
    ]);

    // Auto-select English default track when external tracks arrive (if user hasn't picked one yet)
    if (subtitleTracks && subtitleTracks.length > 0) {
      const def = subtitleTracks.find((t) => t.default);
      if (def) {
        setSub((curr) => (curr === "off" ? `ext-${def.id}` : curr));
      }
    }
  }, [subtitleUrl, subtitleLabel, subtitleTracks]);

  // Apply subtitle selection + manual subtitle delay (0–15s)
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    const extTrackMap = new Map((subtitleTracks ?? []).map((t) => [`ext-${t.id}`, t]));
    const activeExt = extTrackMap.get(sub);

    const applyDelayToTrack = (track: TextTrack) => {
      if (!track.cues || track.cues.length === 0) return;
      const prevDelay = appliedSubDelayRef.current.get(track) ?? 0;
      const delta = subDelaySec - prevDelay;
      if (Math.abs(delta) < 0.01) return;
      for (let i = 0; i < track.cues.length; i++) {
        const cue = track.cues[i];
        if (!cue) continue;
        cue.startTime = Math.max(0, cue.startTime + delta);
        cue.endTime = Math.max(cue.startTime + 0.1, cue.endTime + delta);
      }
      appliedSubDelayRef.current.set(track, subDelaySec);
    };

    const tracks = Array.from(v.textTracks);
    const cleanups: Array<() => void> = [];
    for (const t of tracks) {
      if (t.kind === "metadata") continue;
      const isSingleMatch = sub === "vtt-0" && t.label === (subtitleLabel || "Subtitles");
      const isExtMatch = Boolean(activeExt && t.label === activeExt.label && (!activeExt.srclang || t.language === activeExt.srclang || !t.language));
      if (isSingleMatch || isExtMatch) {
        t.mode = "showing";
        applyDelayToTrack(t);
        const onCueChange = () => applyDelayToTrack(t);
        t.addEventListener("cuechange", onCueChange);
        cleanups.push(() => t.removeEventListener("cuechange", onCueChange));
      } else {
        t.mode = "disabled";
      }
    }
    if (hlsRef.current) {
      hlsRef.current.subtitleTrack = sub.startsWith("hls-") ? Number(sub.slice(4)) : -1;
      hlsRef.current.subtitleDisplay = sub.startsWith("hls-");
    }
    return () => {
      cleanups.forEach((fn) => fn());
    };
  }, [sub, subtitleLabel, subtitleTracks, subDelaySec]);

  useEffect(() => { if (hlsRef.current) hlsRef.current.currentLevel = Number(quality); }, [quality]);
  // Prevent free-preview speed-running (>1x playback rate)
  useEffect(() => {
    if (video.current) {
      video.current.playbackRate = isFreePreview ? Math.min(1, Number(rate)) : Number(rate);
    }
  }, [rate, isFreePreview]);
  useEffect(() => {
    if (video.current) {
      video.current.volume = volume;
      video.current.muted = muted;
    }
  }, [volume, muted]);

  const handleUnmute = useCallback(() => {
    const v = video.current;
    const nextVol = volumeRef.current > 0 ? volumeRef.current : 1;
    setVolume(nextVol);
    setMuted(false);
    setAutoplayMuted(false);
    audioBaselineRef.current = null;
    if (v) {
      v.volume = nextVol;
      v.muted = false;
      ensureNativeAudioTrackEnabled(v as AudioMetricsVideoElement);
      void syncVideoAudioBoost(v, audioBoost, { canUseWebAudio: canUseWebAudioBoost });
      if (v.paused && !locked) {
        void v.play().catch(() => {});
      }
    }
  }, [locked, audioBoost, canUseWebAudioBoost]);

  const handleSelectAudioOption = useCallback(
    (optionId: string) => {
      const v = video.current;
      if (v && Number.isFinite(v.currentTime) && v.currentTime > 0) {
        lastKnownTimeRef.current = v.currentTime;
      }
      setAudioLostBanner(false);
      audioBaselineRef.current = null;

      if (optionId.startsWith("hls-") && hlsRef.current) {
        const idx = Number(optionId.slice(4));
        if (Number.isFinite(idx) && idx >= 0) {
          hlsRef.current.audioTrack = idx;
          setSelectedAudioTrack(optionId);
        }
        return;
      }

      if (optionId.startsWith("native-") && v) {
        const idx = Number(optionId.slice(7));
        if (selectNativeAudioTrack(v as AudioMetricsVideoElement, idx)) {
          setSelectedAudioTrack(optionId);
        }
        return;
      }

      if (optionId === "primary") {
        setActiveAltAudioId(null);
        setSelectedAudioTrack("primary");
        return;
      }

      if (optionId.startsWith("alt-")) {
        const altId = optionId.slice(4);
        if (alternateAudioSources?.some((a) => a.id === altId)) {
          setActiveAltAudioId(altId);
          setSelectedAudioTrack(optionId);
        }
      }
    },
    [alternateAudioSources],
  );

  // Recovers audio when silent playback or mid-movie audio dropout is detected (or triggered manually)
  const recoverAudioPipeline = useCallback(
    (reason: AudioLossReason | "manual", isAutomatic: boolean) => {
      const v = video.current as AudioMetricsVideoElement | null;
      if (!v || locked) return;

      const currentPos = Number.isFinite(v.currentTime) ? v.currentTime : lastKnownTimeRef.current;
      if (currentPos > 0) {
        lastKnownTimeRef.current = currentPos;
      }
      audioBaselineRef.current = null;

      // 1. Ensure native track is enabled (or rotate to another native audio track if available)
      if (!hlsRef.current) {
        if (ensureNativeAudioTrackEnabled(v)) {
          setAudioLostBanner(false);
          return;
        }
        if (v.audioTracks && v.audioTracks.length > 1) {
          let activeIdx = 0;
          for (let i = 0; i < v.audioTracks.length; i++) {
            if (v.audioTracks[i]?.enabled) activeIdx = i;
          }
          const nextIdx = (activeIdx + 1) % v.audioTracks.length;
          if (selectNativeAudioTrack(v, nextIdx)) {
            setSelectedAudioTrack(`native-${nextIdx}`);
            setAudioLostBanner(false);
            return;
          }
        }
      }

      // 2. HLS stream recovery: switch audio track or swap audio codec + recoverMediaError
      if (hlsRef.current) {
        const hls = hlsRef.current;
        if (Array.isArray(hls.audioTracks) && hls.audioTracks.length > 1) {
          const nextIdx = (Math.max(0, hls.audioTrack) + 1) % hls.audioTracks.length;
          hls.audioTrack = nextIdx;
          setSelectedAudioTrack(`hls-${nextIdx}`);
          setAudioLostBanner(false);
          return;
        }
        if (!hlsAudioSwapAttemptedRef.current || !isAutomatic) {
          hlsAudioSwapAttemptedRef.current = true;
          setAudioRecovering(true);
          hls.swapAudioCodec();
          hls.recoverMediaError();
          window.setTimeout(() => setAudioRecovering(false), 1500);
          return;
        }
      }

      // 3. Progressive MP4 mid-playback audio dropout: nudge currentTime to flush browser audio decoder
      if (reason === "audio-dropout" && isAutomatic && audioRecoveryAttemptsRef.current === 1) {
        setAudioRecovering(true);
        try {
          const desiredVol = volumeRef.current > 0 ? volumeRef.current : 1;
          v.muted = false;
          v.volume = desiredVol;
          if (currentPos > 0.3) {
            v.currentTime = Math.max(0, currentPos - 0.15);
          }
          void v.play().catch(() => {});
        } catch {
          // Ignore seek errors and allow fallback reload on next attempt
        }
        window.setTimeout(() => setAudioRecovering(false), 1200);
        return;
      }

      // 4. Switch to an alternate server audio source (e.g. Original / Translated) if available
      if (alternateAudioSources && alternateAudioSources.length > 0 && !activeAltAudioId) {
        const nextAlt = alternateAudioSources[0];
        if (nextAlt) {
          setAudioRecovering(true);
          setAudioLostBanner(false);
          setActiveAltAudioId(nextAlt.id);
          setSelectedAudioTrack(`alt-${nextAlt.id}`);
          toast.info(`Switched to ${nextAlt.label} to restore sound.`);
          window.setTimeout(() => setAudioRecovering(false), 1500);
          return;
        }
      }

      // 5. Try next authorized fallback CDN URL if available, otherwise perform a clean timestamp-preserving reload
      setAudioRecovering(true);
      setAudioLostBanner(false);
      if (!activeAltAudioId && fallbackIndex + 1 < orderedFallbacks.length) {
        setFallbackIndex((idx) => idx + 1);
      } else {
        setReloadNonce((n) => n + 1);
      }
      if (!isAutomatic) {
        toast.info("Resetting audio stream…");
      }
      window.setTimeout(() => setAudioRecovering(false), 1500);
    },
    [activeAltAudioId, alternateAudioSources, fallbackIndex, orderedFallbacks.length, locked],
  );

  // Runtime audio-loss watchdog: detects video-only playback or mid-movie audio dropout and auto-recovers
  useEffect(() => {
    if (!actuallyPlaying || muted || volume <= 0) {
      audioBaselineRef.current = null;
      return;
    }

    const timer = window.setInterval(() => {
      const v = video.current as AudioMetricsVideoElement | null;
      if (!v || v.paused || v.muted || v.volume <= 0 || v.readyState < 2) {
        audioBaselineRef.current = null;
        return;
      }

      const snap = captureAudioDecodeSnapshot(v);
      if (snap.audioBytes !== null && snap.audioBytes > peakAudioBytesRef.current) {
        peakAudioBytesRef.current = snap.audioBytes;
      }

      const baseline = audioBaselineRef.current;
      if (!baseline || snap.currentTime < baseline.currentTime - 0.5) {
        audioBaselineRef.current = snap;
        return;
      }

      // If audio is actively decoding, advance baseline & clear any stale audio warning
      if (
        baseline.audioBytes !== null &&
        snap.audioBytes !== null &&
        snap.audioBytes > baseline.audioBytes
      ) {
        audioBaselineRef.current = snap;
        setAudioLostBanner(false);
        return;
      }

      const evaluation = evaluateAudioHealth({
        baseline,
        current: snap,
        peakAudioBytes: peakAudioBytesRef.current,
        isPlayingUnmuted: true,
      });

      if (evaluation.status === "lost" && evaluation.reason) {
        if (audioRecoveryAttemptsRef.current < 2) {
          audioRecoveryAttemptsRef.current += 1;
          recoverAudioPipeline(evaluation.reason, true);
        } else {
          setAudioLostBanner(true);
        }
      }
    }, 1500);

    return () => window.clearInterval(timer);
  }, [actuallyPlaying, muted, volume, recoverAudioPipeline]);

  const watchHistoryMetaRef = useRef<WatchHistorySessionMeta | undefined>(watchHistoryMeta);
  watchHistoryMetaRef.current = watchHistoryMeta;
  const fsHistoryPushedRef = useRef(false);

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

  const save = useCallback(
    (force = false, keepalive = false, finishedOverride = false) => {
      if (isLive) return;
      if (playing && !error && !locked && !ended) {
        flushActiveWatchDelta();
      }
      const v = video.current;
      const rawPos = v && Number.isFinite(v.currentTime) ? v.currentTime : lastKnownTimeRef.current;
      const rawDur = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : duration;
      if (!Number.isFinite(rawDur) || rawDur <= 0) return;
      const now = Date.now();
      if (!force && now - lastSave.current < 10_000) return;
      const posSec = Math.max(0, Math.floor(rawPos));
      const durSec = Math.max(0, Math.floor(rawDur));
      const meta = watchHistoryMetaRef.current;
      const isFinished =
        finishedOverride ||
        isCompletedProgress(posSec, durSec, {
          creditsStartSeconds: meta?.creditsStartSeconds,
        });
      const watchedSec = Math.floor(activeWatchedSecondsRef.current);
      // Do not record anything for less than 60 seconds of active watch time (unless finished)
      if (!isFinished && watchedSec < MIN_WATCH_HISTORY_SECONDS) return;

      lastSave.current = now;
      onProgress?.(posSec, durSec);
      if (meta) {
        saveWatchProgress(
          {
            ...meta,
            positionSeconds: posSec,
            durationSeconds: durSec,
            watchedSeconds: watchedSec,
            finished: isFinished,
            lastWatchedAt: new Date(now).toISOString(),
            ...(isFinished ? { finishedAt: new Date(now).toISOString() } : {}),
          },
          { keepalive, token: accessTokenRef.current },
        );
      }
    },
    [duration, ended, error, flushActiveWatchDelta, isLive, locked, onProgress, playing],
  );

  // Save playback progress immediately when the browser tab becomes hidden or page unloads
  useEffect(() => {
    if (typeof window === "undefined" || isLive) return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        save(true, true);
      }
    };
    const onPageHide = () => {
      save(true, true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [isLive, save]);

  // If free preview hits 0 while minimized, automatically restore so the subscription paywall is shown
  useEffect(() => {
    if (locked && isMini) {
      onRestore?.();
    }
  }, [locked, isMini, onRestore]);

  // Register imperative handles on the persistent player controller above routing
  useEffect(() => {
    if (!onRegisterController) return;
    const handle: PlayerControllerHandle = {
      flushProgress: (opts) => save(true, Boolean(opts?.keepalive)),
      isPlaying: () => {
        const v = video.current;
        if (locked || error || ended) return false;
        if (v) return !v.paused && !v.ended;
        return playing;
      },
      isFullscreen: () => full,
      exitFullscreen: () => exitAllFullscreen(),
      seekToBeginning: () => {
        const v = video.current;
        if (v && !locked) {
          try {
            v.currentTime = 0;
          } catch {
            // Ignore seek before metadata
          }
        }
        lastKnownTimeRef.current = 0;
        setTime(0);
        setEnded(false);
      },
      getCurrentTime: () => video.current?.currentTime ?? lastKnownTimeRef.current ?? 0,
    };
    onRegisterController(handle);
    return () => onRegisterController(null);
  }, [ended, error, exitAllFullscreen, full, locked, onRegisterController, playing, save]);

  // Browser/Phone Back button while in fullscreen: first Back exits fullscreen without leaving the watch page
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (isMini) {
      fsHistoryPushedRef.current = false;
      return;
    }
    if (full && !fsHistoryPushedRef.current) {
      try {
        window.history.pushState(
          { ...(window.history.state ?? {}), __msPlayerFs: true },
          "",
          window.location.href,
        );
        fsHistoryPushedRef.current = true;
      } catch {
        // Ignore history pushState restriction
      }
    }
    if (!full && fsHistoryPushedRef.current) {
      fsHistoryPushedRef.current = false;
      if (window.history.state && (window.history.state as { __msPlayerFs?: boolean }).__msPlayerFs) {
        window.history.back();
      }
    }
  }, [full, isMini]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      if (fsHistoryPushedRef.current) {
        fsHistoryPushedRef.current = false;
        if (full) {
          void exitAllFullscreen();
        }
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [exitAllFullscreen, full]);

  // Automatically resume playback after temporary network drops without tearing down the player
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOnline = () => {
      if (locked || !wantsToPlayRef.current || lastPauseWasUserRef.current || autoplayBlockedRef.current) return;
      const v = video.current;
      if (!v) return;
      if (hlsRef.current) {
        hlsRef.current.startLoad();
        void v.play().catch(() => {});
        return;
      }
      if (v.error || v.networkState === HTMLMediaElement.NETWORK_NO_SOURCE) {
        setError(null);
        setReloadNonce((n) => n + 1);
      } else if (v.paused || v.readyState < 3) {
        void v.play().catch(() => {});
      }
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [locked]);

  const flushPlaybackSummary = useCallback(() => {
    if (!startupReportedRef.current || rebufferCountRef.current <= 0) return;
    const isHls = /\.m3u8($|\?)/i.test(activeSrc);
    reportPlaybackMetric({
      kind: "summary",
      provider: telemetryCtxRef.current?.provider ?? "unknown",
      format: isHls ? "hls" : "mp4",
      rebufferCount: rebufferCountRef.current,
      rebufferDurationMs: rebufferDurationMsRef.current,
      resolution: activeResolutionRef.current,
    });
    rebufferCountRef.current = 0;
    rebufferDurationMsRef.current = 0;
  }, [activeSrc]);

  const saveRef = useRef(save);
  saveRef.current = save;
  const flushPlaybackSummaryRef = useRef(flushPlaybackSummary);
  flushPlaybackSummaryRef.current = flushPlaybackSummary;

  useEffect(() => () => {
    window.clearTimeout(backResetTimer.current);
    window.clearTimeout(retryTimer.current);
    window.clearTimeout(stallTimer.current);
    window.clearTimeout(sourceRefreshTimer.current);
    window.clearTimeout(bufferingDelayTimer.current);
    window.clearTimeout(networkStallTimer.current);
    window.clearTimeout(persistentStallTimer.current);
    window.clearTimeout(longBufferingTimer.current);
    window.clearTimeout(slowBufferingTimerRef.current);
    window.clearTimeout(hideTimer.current);
    document.documentElement.removeAttribute("data-player-fullscreen");
    flushPlaybackSummaryRef.current();
    saveRef.current(true, true);
    disposeVideoAudioBoost(video.current);
  }, []);

  const notifySeekBlocked = useCallback(() => {
    const now = Date.now();
    if (now - lastSeekHintAt.current < 3500) return;
    lastSeekHintAt.current = now;
    toast.info("Subscribe to seek ahead and unlock full playback.");
  }, []);

  const seekTo = useCallback((targetSeconds: number) => {
    const v = video.current;
    if (!v || locked) return;
    const maxDuration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : duration || 0;
    let nextTime = Math.max(0, Math.min(maxDuration, targetSeconds));
    if (isFreePreview) {
      const ceiling = Math.min(FREE_PREVIEW_SECONDS, maxWatchedRef.current);
      if (nextTime > ceiling + 0.5) {
        nextTime = ceiling;
        notifySeekBlocked();
      }
    }
    v.currentTime = nextTime;
    lastKnownTimeRef.current = nextTime;
    setTime(nextTime);
  }, [duration, isFreePreview, locked, notifySeekBlocked]);

  const handleRetryPlayback = useCallback(() => {
    window.clearTimeout(stallTimer.current);
    window.clearTimeout(retryTimer.current);
    window.clearTimeout(sourceRefreshTimer.current);
    mp4RetryCountRef.current = 0;
    sourceExpiredTriggeredRef.current = false;
    autoplayBlockedRef.current = false;
    lastPauseWasUserRef.current = false;
    autoPlayRetryCountRef.current = 0;
    rapidPauseTimestampsRef.current = [];
    wantsToPlayRef.current = true;
    setAutoplayBlocked(false);
    setFallbackIndex(-1);
    setError(null);
    setLoading(true);
    setReloadNonce((n) => n + 1);
  }, []);

  const handleBack = useCallback((e?: MouseEvent<HTMLButtonElement>) => {
    e?.stopPropagation();
    if (backInFlightRef.current) return;
    backInFlightRef.current = true;
    window.clearTimeout(backResetTimer.current);
    backResetTimer.current = window.setTimeout(() => {
      backInFlightRef.current = false;
    }, 350);

    // 1. Exit fullscreen immediately without blocking or forcing a second Back click.
    // Clear fsHistoryPushedRef before navigating so the fullscreen effect never fires a second history.back().
    if (full || fsHistoryPushedRef.current) {
      fsHistoryPushedRef.current = false;
      void exitAllFullscreen();
    }

    save(true);

    // 2. Persistent player mode (mounted above routing): delegate to provider without tearing down `<video>`
    //    so pressing Back while playing seamlessly minimizes into the floating mini-player!
    if (onBack) {
      onBack();
      return;
    }

    // 3. Standalone inline player fallback
    window.clearTimeout(retryTimer.current);
    window.clearTimeout(stallTimer.current);
    window.clearTimeout(bufferingDelayTimer.current);
    window.clearTimeout(networkStallTimer.current);
    window.clearTimeout(persistentStallTimer.current);
    window.clearTimeout(longBufferingTimer.current);
    window.clearTimeout(sourceRefreshTimer.current);
    window.clearTimeout(hideTimer.current);

    const v = video.current;
    if (v) {
      try {
        v.pause();
        v.removeAttribute("src");
        v.load();
      } catch {
        // Ignore media teardown errors
      }
    }
    if (hlsRef.current) {
      try {
        hlsRef.current.stopLoad();
        hlsRef.current.destroy();
      } catch {
        // Ignore HLS teardown errors
      }
      hlsRef.current = null;
    }
    void exitAllFullscreen();

    const safeTarget = backTo && backTo.startsWith("/") ? backTo : "/";
    void Promise.resolve(router.navigate({ href: safeTarget, replace: true })).catch(() => {
      if (typeof window !== "undefined") {
        window.location.replace(safeTarget);
      }
    });
  }, [backTo, exitAllFullscreen, full, onBack, router, save]);

  const scheduleAutoHide = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      if (!video.current?.paused && menuOpenCountRef.current === 0) {
        setShowUi(false);
      }
    }, 3500);
  }, []);

  const poke = useCallback(() => {
    setShowUi(true);
    scheduleAutoHide();
  }, [scheduleAutoHide]);

  const toggle = useCallback(() => {
    const v = video.current;
    if (!v || locked) return;
    if (v.paused) {
      lastPauseWasUserRef.current = false;
      autoplayBlockedRef.current = false;
      autoPlayRetryCountRef.current = 0;
      rapidPauseTimestampsRef.current = [];
      wantsToPlayRef.current = true;
      setAutoplayBlocked(false);
      attemptPlayWithAudio(v, "user_tap_play");
    } else {
      lastPauseWasUserRef.current = true;
      wantsToPlayRef.current = false;
      v.pause();
    }
    poke();
  }, [attemptPlayWithAudio, locked, poke]);

  const skip = useCallback((s: number) => {
    const v = video.current;
    if (!v || locked) return;
    seekTo(v.currentTime + s);
    poke();
  }, [locked, seekTo, poke]);

  /**
   * Cross-browser true fullscreen toggle:
   * 1. Android Chrome, Samsung Internet, iPadOS Safari, Desktop: standard/webkit Fullscreen API on player container
   *    (+ optional landscape orientation lock on mobile touch screens).
   * 2. iPhone Safari (where container Fullscreen API is unavailable):
   *    - Premium streams use native iOS `<video>.webkitEnterFullscreen()` so Safari's bars vanish completely.
   *    - Free preview or embedded webviews fall back cleanly to full-viewport pseudo-fullscreen (`fixed inset-0 z-[9999]`)
   *      so custom overlays, countdown badge, and paywall remain functional.
   */
  const toggleFull = useCallback(async () => {
    if (locked) return;
    const container = wrap.current as FullscreenElement | null;
    const v = video.current as WebKitVideoElement | null;

    if (full) {
      await exitAllFullscreen();
      poke();
      return;
    }

    // 1. Try native container Fullscreen API (Android Chrome, Samsung Internet, Desktop, iPadOS)
    const requestContainerFs =
      container?.requestFullscreen?.bind(container) ??
      container?.webkitRequestFullscreen?.bind(container);

    if (requestContainerFs) {
      try {
        await requestContainerFs();
        setNativeFull(true);
        // Best-effort landscape lock on touch smartphones (ignored silently on desktop or when disallowed)
        if (lastPointerTypeRef.current === "touch" && window.innerWidth < 1024) {
          const orientation = screen.orientation as LockableOrientation | undefined;
          await orientation?.lock?.("landscape").catch(() => {});
        }
        poke();
        return;
      } catch {
        // Fall through to iOS WebKit / full-viewport fallback
      }
    }

    // 2. iOS Safari native video fullscreen (for full playback when container FS is unsupported)
    if (
      !isFreePreviewRef.current &&
      v &&
      typeof v.webkitEnterFullscreen === "function" &&
      v.webkitSupportsFullscreen !== false
    ) {
      try {
        v.webkitEnterFullscreen();
        setIosVideoFull(true);
        return;
      } catch {
        // Fall through to full-viewport pseudo-fullscreen
      }
    }

    // 3. Full-viewport immersive pseudo-fullscreen fallback (iOS Safari free preview, webviews, iframes)
    setPseudoFull(true);
    window.scrollTo(0, 1);
    poke();
  }, [exitAllFullscreen, full, locked, poke]);

  // Listen to native fullscreen changes (standard + webkit) and iOS Safari video fullscreen events
  useEffect(() => {
    const onFsChange = () => {
      const active = Boolean(getNativeFullscreenElement());
      setNativeFull(active);
      if (!active) {
        try {
          const orientation = screen.orientation as LockableOrientation | undefined;
          orientation?.unlock?.();
        } catch {
          // Ignore unlock errors
        }
      }
      setShowUi(true);
      scheduleAutoHide();
    };

    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);

    const v = video.current;
    const onWebkitBegin = () => setIosVideoFull(true);
    const onWebkitEnd = () => {
      setIosVideoFull(false);
      setShowUi(true);
      scheduleAutoHide();
    };
    v?.addEventListener("webkitbeginfullscreen", onWebkitBegin);
    v?.addEventListener("webkitendfullscreen", onWebkitEnd);

    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange);
      v?.removeEventListener("webkitbeginfullscreen", onWebkitBegin);
      v?.removeEventListener("webkitendfullscreen", onWebkitEnd);
    };
  }, [scheduleAutoHide]);

  // Track native browser Picture-in-Picture availability and state
  useEffect(() => {
    const v = video.current;
    setNativePipSupported(isNativePictureInPictureSupported(v));
    if (!v) return;
    const onEnterPip = () => setNativePip(true);
    const onLeavePip = () => setNativePip(false);
    v.addEventListener("enterpictureinpicture", onEnterPip);
    v.addEventListener("leavepictureinpicture", onLeavePip);
    return () => {
      v.removeEventListener("enterpictureinpicture", onEnterPip);
      v.removeEventListener("leavepictureinpicture", onLeavePip);
    };
  }, [activeSrc]);

  // Exit native PiP automatically if free preview locks
  useEffect(() => {
    if (!locked) return;
    const v = video.current;
    if (v && isVideoInNativePictureInPicture(v)) {
      void toggleNativePictureInPicture(v).catch(() => {});
    }
  }, [locked]);

  const handleToggleNativePip = useCallback(async () => {
    if (locked) return;
    const v = video.current;
    if (!v) return;
    try {
      const entered = await toggleNativePictureInPicture(v);
      setNativePip(entered);
    } catch {
      toast.error("Browser Picture-in-Picture is unavailable for this video.");
    }
  }, [locked]);

  const handleEnterMiniPlayer = useCallback(async () => {
    if (locked) return;
    const v = video.current;
    if (v && isVideoInNativePictureInPicture(v)) {
      await toggleNativePictureInPicture(v).catch(() => {});
    }
    if (full || fsHistoryPushedRef.current) {
      fsHistoryPushedRef.current = false;
      await exitAllFullscreen().catch(() => {});
    }
    save(true);
    if (onMinimize) {
      onMinimize();
      return;
    }
    if (v && isNativePictureInPictureSupported(v)) {
      void toggleNativePictureInPicture(v).catch(() => {});
    }
  }, [exitAllFullscreen, full, locked, onMinimize, save]);

  // Properly memoized keyboard listener (only active in full mode so typing on browse/search pages while mini-player runs is never hijacked)
  useEffect(() => {
    if (isMini) return;
    const key = (e: KeyboardEvent) => {
      if (locked) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape" && full) {
        e.preventDefault();
        void exitAllFullscreen();
        return;
      }
      if (e.key === " " || e.key === "k") { e.preventDefault(); toggle(); }
      else if (e.key === "ArrowRight") skip(10);
      else if (e.key === "ArrowLeft") skip(-10);
      else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (muted || volume < 0.99) {
          const nextVol = Math.min(1, Number(((muted ? 0 : volume) + 0.1).toFixed(2)));
          setVolume(nextVol);
          setMuted(false);
          if (nextVol > 0) setAutoplayMuted(false);
        } else if (!corsBlockedForOrigin) {
          const idx = AUDIO_BOOST_LEVELS.indexOf(audioBoost);
          const nextBoost = AUDIO_BOOST_LEVELS[Math.min(AUDIO_BOOST_LEVELS.length - 1, idx + 1)] ?? audioBoost;
          if (nextBoost !== audioBoost || !canUseWebAudioBoost) {
            handleSelectAudioBoost(canUseWebAudioBoost ? nextBoost : Math.max(1.5, audioBoost));
          }
        }
      }
      else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (audioBoost > 1 && canUseWebAudioBoost) {
          const idx = AUDIO_BOOST_LEVELS.indexOf(audioBoost);
          const prevBoost = AUDIO_BOOST_LEVELS[Math.max(0, idx - 1)] ?? 1;
          handleSelectAudioBoost(prevBoost);
        } else {
          const nextVol = Math.max(0, Number((volume - 0.1).toFixed(2)));
          setVolume(nextVol);
          setMuted(nextVol === 0);
        }
      }
      else if (e.key === "f") void toggleFull();
      else if (e.key === "i") { e.preventDefault(); void handleEnterMiniPlayer(); }
      else if (e.key === "m") setMuted((m) => !m);
      poke();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [isMini, locked, full, exitAllFullscreen, toggle, skip, toggleFull, handleEnterMiniPlayer, poke, muted, volume, corsBlockedForOrigin, audioBoost, canUseWebAudioBoost, handleSelectAudioBoost]);

  // Touch-friendly video surface interaction:
  // - Touch: tapping reveals hidden controls (without pausing); tapping again hides them when playing.
  // - Mouse: clicking toggles play/pause; double-clicking toggles fullscreen (standard desktop UX).
  const handleVideoPointerDown = (e: PointerEvent<HTMLVideoElement>) => {
    lastPointerTypeRef.current = e.pointerType || "mouse";
  };

  const handleVideoClick = () => {
    if (locked) return;
    if (lastPointerTypeRef.current === "touch") {
      if (!showUi) {
        poke();
      } else if (playing) {
        window.clearTimeout(hideTimer.current);
        setShowUi(false);
      } else {
        poke();
      }
      return;
    }
    toggle();
  };

  const handleMenuOpenChange = (open: boolean) => {
    menuOpenCountRef.current = Math.max(0, menuOpenCountRef.current + (open ? 1 : -1));
    if (open) {
      window.clearTimeout(hideTimer.current);
      setShowUi(true);
    } else {
      scheduleAutoHide();
    }
  };



  const triggerRangeReconnect = useCallback(() => {
    const v = video.current;
    if (v && Number.isFinite(v.currentTime) && v.currentTime > 0) {
      lastKnownTimeRef.current = v.currentTime;
    }
    window.clearTimeout(networkStallTimer.current);
    window.clearTimeout(persistentStallTimer.current);
    window.clearTimeout(longBufferingTimer.current);

    if (hlsRef.current) {
      setLoading(true);
      hlsRef.current.startLoad();
      return;
    }

    if (mp4RetryCountRef.current < 2) {
      mp4RetryCountRef.current += 1;
      setLoading(true);
      setReloadNonce((n) => n + 1);
      return;
    }
    if (fallbackIndex + 1 < orderedFallbacks.length) {
      mp4RetryCountRef.current = 0;
      setLoading(true);
      setFallbackIndex((idx) => idx + 1);
      return;
    }
    if (
      requestSourceRefresh(
        "range_reconnect_exhausted",
        "The video stream stalled. Tap Retry playback to reconnect.",
      )
    ) {
      return;
    }
    failPlayback("range_reconnect_exhausted", "The video stream stalled. Tap Retry playback to reconnect.");
  }, [fallbackIndex, orderedFallbacks.length, requestSourceRefresh, failPlayback]);

  const containerDimensions =
    !isMini && pseudoFull && viewportSize
      ? { width: `${viewportSize.w}px`, height: `${viewportSize.h}px` }
      : isMini
        ? { bottom: "max(0.75rem, env(safe-area-inset-bottom))" }
        : undefined;

  const showUpNextOffer =
    !isMini &&
    !locked &&
    !isFreePreview &&
    Boolean(next || nextHref) &&
    (ended || isCompletedProgress(time, duration));

  return (
    <div
      ref={wrap}
      data-ms-ui={isMini ? "mini-player" : "video-player"}
      style={containerDimensions}
      onPointerDown={(e) => {
        lastPointerTypeRef.current = e.pointerType || "mouse";
      }}
      onMouseMove={() => {
        if (!isMini && lastPointerTypeRef.current !== "touch") poke();
      }}
      className={cn(
        "ms-player-root overflow-hidden bg-black select-none touch-manipulation",
        isMini
          ? "fixed right-3 z-50 w-[280px] max-w-[calc(100vw-1.5rem)] rounded-xl border border-white/15 shadow-2xl shadow-black/75 sm:right-5 sm:w-[356px]"
          : pseudoFull
            ? "fixed inset-0 z-[9999] h-[100dvh] w-[100vw] max-w-none rounded-none"
            : "fixed inset-0 z-[60] h-[100dvh] w-full max-w-full rounded-none",
        !isMini && !showUi && !locked && "cursor-none",
      )}
    >
      <div className={cn("relative bg-black", isMini ? "aspect-video w-full" : "h-full w-full")}>
      <video
        ref={video}
        poster={poster}
        autoPlay={!locked}
        preload="auto"
        playsInline
        // Legacy iOS Safari inline playback attribute + no-referrer for direct CDN playback
        {...({ "webkit-playsinline": "true", referrerPolicy: "no-referrer" } as Record<string, string>)}
        crossOrigin={videoCrossOrigin}
        className="h-full w-full object-contain"
        onPointerDown={handleVideoPointerDown}
        onClick={() => {
          if (isMini) {
            onRestore?.();
            return;
          }
          handleVideoClick();
        }}
        onDoubleClick={() => {
          if (isMini) {
            onRestore?.();
            return;
          }
          if (lastPointerTypeRef.current !== "touch") void toggleFull();
        }}
        onLoadStart={(e) => {
          logPlaybackStage({
            stage: "loadstart",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: e.currentTarget,
          });
        }}
        onSuspend={(e) => {
          logPlaybackStage({
            stage: "suspend",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: e.currentTarget,
          });
        }}
        onEmptied={(e) => {
          logPlaybackStage({
            stage: "emptied",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: e.currentTarget,
          });
        }}
        onPlay={(e) => {
          if (locked) {
            e.currentTarget.pause();
            return;
          }
          lastPlayEventAtRef.current = Date.now();
          lastActiveTickMsRef.current = Date.now();
          lastPauseWasUserRef.current = false;
          autoplayBlockedRef.current = false;
          setAutoplayBlocked(false);
          wantsToPlayRef.current = true;
          setPlaying(true);
          setEnded(false);
          void syncVideoAudioBoost(e.currentTarget, audioBoost, {
            canUseWebAudio: canUseWebAudioBoost,
          });
          scheduleAutoHide();
        }}
        onPause={(e) => {
          if (backInFlightRef.current || sourceChangingRef.current) return;
          window.clearTimeout(bufferingDelayTimer.current);
          window.clearTimeout(networkStallTimer.current);
          window.clearTimeout(persistentStallTimer.current);
          window.clearTimeout(longBufferingTimer.current);
          logPlaybackStage({
            stage: "pause",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: e.currentTarget,
          });
          const now = Date.now();
          // Circuit breaker: if playback keeps immediately pausing (<1.2s after onPlay)
          // 3+ times inside 4s, stop auto-retrying so the Play/Pause icon never blinks forever.
          if (
            !lastPauseWasUserRef.current &&
            !e.currentTarget.ended &&
            !e.currentTarget.seeking &&
            e.currentTarget.readyState >= 2 &&
            lastPlayEventAtRef.current > 0 &&
            now - lastPlayEventAtRef.current < 1_200
          ) {
            const recent = rapidPauseTimestampsRef.current.filter((ts) => now - ts < 4_000);
            recent.push(now);
            rapidPauseTimestampsRef.current = recent;
            if (recent.length >= 3) {
              wantsToPlayRef.current = false;
              autoplayBlockedRef.current = true;
              setAutoplayBlocked(true);
              setPlaying(false);
              setLoading(false);
              setShowUi(true);
              window.clearTimeout(hideTimer.current);
              return;
            }
          }
          flushActiveWatchDelta();
          lastActiveTickMsRef.current = null;
          setPlaying(false);
          setLoading(false);
          setShowUi(true);
          window.clearTimeout(hideTimer.current);
          save(true);
        }}
        onWaiting={(e) => {
          if (backInFlightRef.current) return;
          logPlaybackStage({
            stage: "waiting",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: e.currentTarget,
            detail: { hasFirstFrame: hasFirstFrameRef.current },
          });
          if (!hasFirstFrameRef.current) {
            setLoading(true);
            return;
          }
          window.clearTimeout(bufferingDelayTimer.current);
          bufferingDelayTimer.current = window.setTimeout(() => {
            const v = video.current;
            if (v && (wantsToPlayRef.current || !v.paused) && v.readyState < 3) {
              if (rebufferStartedAtRef.current === null) {
                rebufferStartedAtRef.current = Date.now();
                rebufferCountRef.current += 1;
              }
              setLoading(true);
              window.clearTimeout(longBufferingTimer.current);
              longBufferingTimer.current = window.setTimeout(() => {
                const cur = video.current;
                if (cur && (wantsToPlayRef.current || !cur.paused) && cur.readyState < 3 && !locked) {
                  if (!hlsRef.current) {
                    stepDownExternalQuality();
                  }
                }
              }, 5_500);
            }
          }, 350);
        }}
        onStalled={(e) => {
          logPlaybackStage({
            stage: "stalled",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: e.currentTarget,
            detail: { hasFirstFrame: hasFirstFrameRef.current },
          });
          if (locked || !wantsToPlayRef.current) return;
          window.clearTimeout(networkStallTimer.current);
          window.clearTimeout(persistentStallTimer.current);
          networkStallTimer.current = window.setTimeout(() => {
            const v = video.current;
            if (!v || v.paused || v.readyState >= 3 || locked || lastPauseWasUserRef.current) return;
            const bufferedAhead =
              v.buffered.length > 0 ? v.buffered.end(v.buffered.length - 1) - v.currentTime : 0;
            if (bufferedAhead >= 2) return;
            if (hlsRef.current) {
              hlsRef.current.startLoad();
              return;
            }
            // Gentle resume nudge for stalled MP4 Range reads when browser is online
            if (
              wantsToPlayRef.current &&
              !autoplayBlockedRef.current &&
              (typeof navigator === "undefined" || navigator.onLine !== false)
            ) {
              void v.play().catch(() => {});
            }
          }, 3_500);
          // If the MP4 Range socket stays wedged after 9s while online (after first frame), reconnect cleanly
          persistentStallTimer.current = window.setTimeout(() => {
            const v = video.current;
            if (!hasFirstFrameRef.current || !v || v.paused || v.readyState >= 3 || locked || hlsRef.current) return;
            const bufferedAhead =
              v.buffered.length > 0 ? v.buffered.end(v.buffered.length - 1) - v.currentTime : 0;
            if (bufferedAhead >= 2) return;
            if (typeof navigator !== "undefined" && navigator.onLine === false) return;
            triggerRangeReconnect();
          }, 9_000);
        }}
        onPlaying={(e) => {
          window.clearTimeout(stallTimer.current);
          window.clearTimeout(sourceRefreshTimer.current);
          window.clearTimeout(bufferingDelayTimer.current);
          window.clearTimeout(networkStallTimer.current);
          window.clearTimeout(persistentStallTimer.current);
          window.clearTimeout(longBufferingTimer.current);
          autoplayBlockedRef.current = false;
          setAutoplayBlocked(false);
          logPlaybackStage({
            stage: "playing",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: e.currentTarget,
          });
          if (rebufferStartedAtRef.current !== null) {
            rebufferDurationMsRef.current += Math.max(0, Date.now() - rebufferStartedAtRef.current);
            rebufferStartedAtRef.current = null;
          }
          if (!startupReportedRef.current) {
            startupReportedRef.current = true;
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            const originTs = telemetryCtxRef.current?.clickStartedAt ?? loadStartPerfRef.current;
            const ttff = Math.max(0, Math.round(now - originTs));
            const isHls = /\.m3u8($|\?)/i.test(activeSrc);
            reportPlaybackMetric({
              kind: "startup",
              provider: telemetryCtxRef.current?.provider ?? "unknown",
              format: isHls ? "hls" : "mp4",
              streamFetchMs: telemetryCtxRef.current?.streamFetchMs,
              playerInitMs: playerInitMsRef.current ?? Math.max(0, Math.round(now - loadStartPerfRef.current)),
              timeToFirstFrameMs: ttff,
              resolution: activeResolutionRef.current ?? (e.currentTarget.videoHeight || undefined),
            });
          }
          hasFirstFrameRef.current = true;
          setLoading(false);
          syncNativeAudioTracks(e.currentTarget);
        }}
        onCanPlay={(e) => {
          const el = e.currentTarget;
          window.clearTimeout(stallTimer.current);
          window.clearTimeout(sourceRefreshTimer.current);
          window.clearTimeout(bufferingDelayTimer.current);
          window.clearTimeout(networkStallTimer.current);
          window.clearTimeout(persistentStallTimer.current);
          window.clearTimeout(longBufferingTimer.current);
          logPlaybackStage({
            stage: "canplay",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: el,
          });
          setLoading(false);
          if (
            el.paused &&
            wantsToPlayRef.current &&
            !lastPauseWasUserRef.current &&
            !autoplayBlockedRef.current &&
            !locked &&
            !ended
          ) {
            attemptPlayWithAudio(el, "canplay");
          }
        }}
        onCanPlayThrough={(e) => {
          const el = e.currentTarget;
          logPlaybackStage({
            stage: "canplaythrough",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: el,
          });
          setLoading(false);
          if (
            el.paused &&
            wantsToPlayRef.current &&
            !lastPauseWasUserRef.current &&
            !autoplayBlockedRef.current &&
            !locked &&
            !ended
          ) {
            attemptPlayWithAudio(el, "canplaythrough");
          }
        }}
        onLoadedData={(e) => {
          const el = e.currentTarget;
          window.clearTimeout(stallTimer.current);
          window.clearTimeout(sourceRefreshTimer.current);
          window.clearTimeout(bufferingDelayTimer.current);
          window.clearTimeout(persistentStallTimer.current);
          window.clearTimeout(longBufferingTimer.current);
          logPlaybackStage({
            stage: "loadeddata",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: el,
          });
          if (el.readyState >= 2) {
            if (!startupReportedRef.current) {
              startupReportedRef.current = true;
              const now = typeof performance !== "undefined" ? performance.now() : Date.now();
              const originTs = telemetryCtxRef.current?.clickStartedAt ?? loadStartPerfRef.current;
              const ttff = Math.max(0, Math.round(now - originTs));
              const isHls = /\.m3u8($|\?)/i.test(activeSrc);
              reportPlaybackMetric({
                kind: "startup",
                provider: telemetryCtxRef.current?.provider ?? "unknown",
                format: isHls ? "hls" : "mp4",
                streamFetchMs: telemetryCtxRef.current?.streamFetchMs,
                playerInitMs: playerInitMsRef.current ?? Math.max(0, Math.round(now - loadStartPerfRef.current)),
                timeToFirstFrameMs: ttff,
                resolution: activeResolutionRef.current ?? (el.videoHeight || undefined),
              });
            }
            hasFirstFrameRef.current = true;
            setLoading(false);
            if (
              el.paused &&
              wantsToPlayRef.current &&
              !lastPauseWasUserRef.current &&
              !autoplayBlockedRef.current &&
              !locked &&
              !ended
            ) {
              attemptPlayWithAudio(el, "loadeddata");
            }
          }
        }}
        onEnded={() => {
          flushActiveWatchDelta();
          lastActiveTickMsRef.current = null;
          wantsToPlayRef.current = false;
          setEnded(true);
          setShowUi(true);
          flushPlaybackSummary();
          save(true, true, true);
          if (next?.episodeId) warmEpisodeStream(next.episodeId);
        }}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          if (playerInitMsRef.current === undefined) {
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            playerInitMsRef.current = Math.max(0, Math.round(now - loadStartPerfRef.current));
          }
          if (!activeResolutionRef.current && el.videoHeight > 0) {
            activeResolutionRef.current = el.videoHeight;
          }
          setDuration(el.duration);
          syncNativeAudioTracks(el);
          logPlaybackStage({
            stage: "loadedmetadata",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: el,
            detail: {
              videoWidth: el.videoWidth,
              videoHeight: el.videoHeight,
              autoplayBlocked: autoplayBlockedRef.current,
            },
          });
          if (autoplayBlockedRef.current) {
            window.clearTimeout(stallTimer.current);
            setLoading(false);
            setShowUi(true);
            return;
          }
          if (el.paused && wantsToPlayRef.current && !lastPauseWasUserRef.current && !locked && !ended) {
            attemptPlayWithAudio(el, "onLoadedMetadata");
          }
        }}
        onVolumeChange={(e) => {
          const el = e.currentTarget;
          setMuted(el.muted);
          setVolume(el.volume);
          if (!el.muted && el.volume > 0) {
            setAutoplayMuted(false);
            audioBaselineRef.current = null;
          }
        }}
        onSeeked={(e) => {
          const el = e.currentTarget;
          audioBaselineRef.current = null;
          logPlaybackStage({
            stage: "seeked",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: el,
          });
          save(true);
          if (el.readyState >= 2 && !hasFirstFrameRef.current) {
            hasFirstFrameRef.current = true;
            setLoading(false);
            if (
              el.paused &&
              wantsToPlayRef.current &&
              !lastPauseWasUserRef.current &&
              !autoplayBlockedRef.current &&
              !locked &&
              !ended
            ) {
              attemptPlayWithAudio(el, "seeked");
            }
          }
        }}
        onError={(e) => {
          if (backInFlightRef.current || locked || hlsRef.current) return;
          window.clearTimeout(stallTimer.current);
          window.clearTimeout(sourceRefreshTimer.current);
          window.clearTimeout(bufferingDelayTimer.current);
          window.clearTimeout(networkStallTimer.current);
          if (activeAltAudioId) {
            setActiveAltAudioId(null);
            setSelectedAudioTrack("primary");
            toast.info("Alternate audio track unavailable — returning to default audio.");
            return;
          }

          // If a CORS-enabled audio boost load failed before first frame, permanently disable CORS boost
          // for this origin and seamlessly reload at the saved timestamp with normal 100% volume.
          if (needsCorsForBoost && !requiresCrossOriginForSubtitles && !hasFirstFrameRef.current && sourceOriginKey) {
            markCorsOriginBlocked(sourceOriginKey);
            setCorsBlockTick((t) => t + 1);
            if (boostCorsOptInOrigin === sourceOriginKey) {
              setBoostCorsOptInOrigin(null);
            }
            setError(null);
            setLoading(true);
            toast.info("Audio boost isn't supported on this server — using normal volume.");
            return;
          }

          const mediaErr = e.currentTarget.error;
          const mediaErrCode = mediaErr?.code;
          const errCodeStr =
            mediaErrCode === 1
              ? "media_err_aborted"
              : mediaErrCode === 2
                ? "media_err_network"
                : mediaErrCode === 3
                  ? "media_err_decode"
                  : mediaErrCode === 4
                    ? "media_err_src_not_supported"
                    : "media_error";
          const errMsgStr =
            mediaErr?.message ||
            (mediaErrCode === 4
              ? "CDN source returned unavailable, expired, or unsupported media."
              : mediaErrCode === 2
                ? "Network error while reading video byte range from CDN."
                : "Playback error detected on direct CDN stream.");

          logPlaybackStage({
            stage: "media_error",
            startedAtPerf: loadStartPerfRef.current,
            src: activeSrc,
            video: e.currentTarget,
            level: "error",
            detail: { errCodeStr, errMsgStr, fallbackIndex, fallbacksTotal: orderedFallbacks.length },
          });

          // Report broken/expired URL diagnostics asynchronously to Admin Streaming Dashboard
          reportPlaybackFailureToServer(activeSrc, errCodeStr, errMsgStr);

          // 1. Immediate deterministic failover when an authorized fallback exists and the
          // current source failed before first frame or with HTTP 403/404/unsupported/decode error
          // (browsers often surface HTTP 403/503 as MEDIA_ERR_NETWORK=2 before metadata loads).
          const hasFallback = fallbackIndex + 1 < orderedFallbacks.length;
          const isImmediateFailoverErr =
            !hasFirstFrameRef.current ||
            mediaErrCode === 4 ||
            mediaErrCode === 3 ||
            mediaErrCode === undefined;
          if (hasFallback && isImmediateFailoverErr) {
            mp4RetryCountRef.current = 0;
            setStatusMessage("Trying backup server…");
            setLoading(true);
            setFallbackIndex((idx) => idx + 1);
            return;
          }

          // 2. Controlled exponential backoff retry on transient network errors (1s -> 2s -> 4s)
          if (mp4RetryCountRef.current < 2 && mediaErrCode !== 3) {
            mp4RetryCountRef.current++;
            const attempt = mp4RetryCountRef.current;
            const backoffMs = computeRetryBackoffMs(attempt);
            setStatusMessage(`Connection dropped — reconnecting (${attempt}/2)…`);
            setLoading(true);
            window.clearTimeout(retryTimer.current);
            retryTimer.current = window.setTimeout(() => {
              setReloadNonce((n) => n + 1);
            }, backoffMs);
            return;
          }

          // 3. Deterministic failover to next authorized alternative CDN/proxy URL
          if (hasFallback) {
            mp4RetryCountRef.current = 0;
            setStatusMessage("Trying backup server…");
            setLoading(true);
            setFallbackIndex((idx) => idx + 1);
            return;
          }

          // 4. Request fresh authorized playback URL if host route supports refresh (e.g. expired signed link)
          if (
            requestSourceRefresh(
              errCodeStr,
              "This video couldn't be loaded right now. Check your connection and retry.",
            )
          ) {
            return;
          }

          failPlayback(
            errCodeStr,
            "This video couldn't be loaded right now. Check your connection and retry.",
          );
        }}
        onSeeking={(e) => {
          if (!isFreePreview) return;
          const v = e.currentTarget;
          const ceiling = Math.min(FREE_PREVIEW_SECONDS, maxWatchedRef.current);
          if (v.currentTime > ceiling + 0.75) {
            v.currentTime = ceiling;
            setTime(ceiling);
            notifySeekBlocked();
          }
        }}
        onTimeUpdate={(e) => {
          const v = e.currentTarget;
          if (!v.paused && v.readyState >= 2 && v.currentTime > 0 && !hasFirstFrameRef.current) {
            hasFirstFrameRef.current = true;
            setLoading(false);
            setPlaying(true);
            autoplayBlockedRef.current = false;
            setAutoplayBlocked(false);
            if (stallTimer.current) {
              window.clearTimeout(stallTimer.current);
              stallTimer.current = undefined;
            }
          }
          // Reset anti-blink retry counters once playback runs steadily for >= 2.5s
          if (
            !v.paused &&
            lastPlayEventAtRef.current > 0 &&
            Date.now() - lastPlayEventAtRef.current >= 2_500 &&
            (autoPlayRetryCountRef.current > 0 || rapidPauseTimestampsRef.current.length > 0)
          ) {
            autoPlayRetryCountRef.current = 0;
            rapidPauseTimestampsRef.current = [];
          }
          if (isFreePreview) {
            const ceiling = Math.min(FREE_PREVIEW_SECONDS, maxWatchedRef.current + 2.5);
            if (v.currentTime > ceiling) {
              v.currentTime = Math.min(FREE_PREVIEW_SECONDS, maxWatchedRef.current);
              notifySeekBlocked();
              return;
            }
            if (v.currentTime > maxWatchedRef.current && v.currentTime <= FREE_PREVIEW_SECONDS) {
              maxWatchedRef.current = v.currentTime;
            }
          }
          lastKnownTimeRef.current = v.currentTime;
          const now = Date.now();
          const minIntervalMs = showUiRef.current ? 400 : 1000;
          if (now - lastUiTimeUpdateRef.current >= minIntervalMs) {
            lastUiTimeUpdateRef.current = now;
            setTime(v.currentTime);
            if (v.buffered.length) {
              const end = v.buffered.end(v.buffered.length - 1);
              if (Math.abs(end - lastBufferedRef.current) >= 1) {
                lastBufferedRef.current = end;
                setBuffered(end);
              }
            }
          }
          if (next?.episodeId && Number.isFinite(v.duration) && v.duration > 0 && v.duration - v.currentTime <= 90) {
            warmEpisodeStream(next.episodeId);
          }
          if (!hlsRef.current && qualitySources && qualitySources.length > 1) {
            maybeStepUpExternalQuality(v);
          }
          if (!v.paused && !v.ended && !error && !locked) {
            if (lastActiveTickMsRef.current === null) {
              lastActiveTickMsRef.current = Date.now();
            } else {
              flushActiveWatchDelta();
            }
          }
          save();
        }}
      >
        {subtitleUrl && <track kind="subtitles" src={subtitleUrl} label={subtitleLabel || "Subtitles"} srcLang="en" />}
        {subtitleTracks?.map((tr) => (
          <track
            key={tr.id}
            kind="subtitles"
            src={tr.src}
            label={tr.label}
            srcLang={tr.srclang}
            default={tr.default}
          />
        ))}
      </video>

      {/* Brand logo overlay anchored to the rendered video frame to cover the top-right MunoWatch watermark */}
      {!error && !locked && <VideoBrandOverlay videoRef={video} compact={isMini} />}

      {/* Compact mini-player quick overlay & top-right preview badge */}
      {isMini && previewLeft !== null && !locked && (
        <div className="pointer-events-none absolute left-2 top-2 z-20 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-medium text-white tabular-nums">
          Preview {fmt(previewLeft)}
        </div>
      )}

      {isMini && loading && !error && !locked && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/35">
          <span className="size-7 animate-spin rounded-full border-2 border-white/20 border-t-primary" />
        </div>
      )}
      </div>

      {/* Compact floating mini-player controls bar (zero reload on browse / restore) */}
      {isMini && (
        <div className="border-t border-white/10 bg-surface/98 text-foreground">
          {!isLive && (
            <div className="h-1 w-full bg-white/15">
              <div
                className="h-full bg-primary transition-[width] duration-300"
                style={{
                  width: `${duration > 0 ? Math.min(100, (time / duration) * 100) : 0}%`,
                }}
              />
            </div>
          )}
          <div className="flex items-center gap-1.5 px-2.5 py-2">
            <button
              type="button"
              onClick={() => onRestore?.()}
              className="min-w-0 flex-1 text-left"
              title="Return to full player"
            >
              <p className="truncate text-xs font-semibold text-foreground">{title}</p>
              <p className="truncate text-[11px] text-muted-foreground tabular-nums">
                {subtitle ? `${subtitle} · ` : ""}
                {isLive ? "LIVE" : `${fmt(time)} / ${fmt(duration)}`}
              </p>
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggle();
              }}
              aria-label={uiPlaying ? "Pause mini-player" : "Play mini-player"}
              title={uiPlaying ? "Pause" : "Play"}
              className="flex size-9 shrink-0 items-center justify-center rounded-lg text-foreground transition hover:bg-white/10 active:scale-95"
            >
              {uiPlaying ? <Pause className="size-4 fill-current" /> : <Play className="size-4 fill-current" />}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (muted || volume === 0) {
                  handleUnmute();
                } else {
                  setMuted(true);
                }
              }}
              aria-label={muted ? "Unmute mini-player" : "Mute mini-player"}
              title={muted ? "Unmute" : "Mute"}
              className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition hover:bg-white/10 hover:text-foreground active:scale-95"
            >
              {muted || volume === 0 ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRestore?.();
              }}
              aria-label="Restore full player"
              title="Restore full player"
              className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition hover:bg-white/10 hover:text-foreground active:scale-95"
            >
              <Maximize2 className="size-4" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                save(true, true);
                onCloseMini?.();
              }}
              aria-label="Close mini-player"
              title="Close player"
              className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition hover:bg-destructive/20 hover:text-destructive active:scale-95"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>
      )}

      {/* Explicit Play overlay when browser autoplay policy pauses video after metadata loads */}
      {!isMini && autoplayBlocked && !playing && !error && !locked && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/45">
          <button
            type="button"
            data-testid="autoplay-blocked-play-btn"
            onClick={(e) => {
              e.stopPropagation();
              autoplayBlockedRef.current = false;
              setAutoplayBlocked(false);
              wantsToPlayRef.current = true;
              const v = video.current;
              if (v) {
                v.muted = false;
                mutedRef.current = false;
                setMuted(false);
                setAutoplayMuted(false);
                void syncVideoAudioBoost(v, audioBoost, { canUseWebAudio: canUseWebAudioBoost });
                attemptPlayWithAudio(v, "user_tap_play");
              }
            }}
            aria-label="Play video"
            className="pointer-events-auto inline-flex items-center gap-3 rounded-full bg-primary px-6 py-3.5 text-sm font-semibold text-primary-foreground shadow-xl transition hover:bg-primary/90 active:scale-95 sm:text-base"
          >
            <Play className="size-5 fill-current" />
            Tap to play
          </button>
        </div>
      )}

      {/* Brief resume notification with one-tap Start over button */}
      {!isMini && resumeBannerSec !== null && !error && !locked && (
        <div
          role="status"
          aria-live="polite"
          data-testid="resume-from-banner"
          className="pointer-events-auto absolute bottom-24 left-4 z-20 flex items-center gap-3 rounded-lg border border-white/15 bg-black/85 px-3.5 py-2 text-xs text-white shadow-xl backdrop-blur-md sm:left-6 sm:text-sm"
        >
          <span className="tabular-nums text-white/90">
            Resuming from {formatTimestamp(resumeBannerSec)}
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const v = video.current;
              if (v) {
                try {
                  v.currentTime = 0;
                } catch {
                  // Ignore seek before metadata
                }
              }
              lastKnownTimeRef.current = 0;
              setTime(0);
              setEnded(false);
              setResumeBannerSec(null);
              save(true);
            }}
            className="rounded-md bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground transition hover:bg-primary/90 active:scale-95"
          >
            Start over
          </button>
          <button
            type="button"
            aria-label="Dismiss resume notice"
            onClick={(e) => {
              e.stopPropagation();
              setResumeBannerSec(null);
            }}
            className="text-white/60 transition hover:text-white"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* Buffering loader with live status and quick recovery actions on slow connections */}
      {!isMini && loading && !error && !locked && !autoplayBlocked && (() => {
        const displayStatus = isOffline
          ? "You appear to be offline — waiting to reconnect…"
          : statusMessage
            ? statusMessage
            : fallbackIndex >= 0
              ? slowBuffering
                ? `Backup server ${fallbackIndex + 1} is taking longer than usual…`
                : `Connected to backup server ${fallbackIndex + 1}…`
              : slowBuffering
                ? "Slow connection — still buffering…"
                : null;
        const currentRes = activeQualityObj?.resolution ?? 1080;
        const lighterOption =
          qualitySources && qualitySources.length > 1
            ? [...qualitySources]
                .filter((q) => q.resolution > 0 && q.resolution < currentRes && q.url !== activeSrc)
                .sort((a, b) => b.resolution - a.resolution)[0] ?? null
            : null;
        const canTryBackup = !activeAltAudioId && fallbackIndex + 1 < orderedFallbacks.length;

        return (
          <div
            role="status"
            aria-label={displayStatus ?? "Loading playback"}
            data-testid="player-loader"
            className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 px-4 text-center"
          >
            <span className="size-11 animate-spin rounded-full border-[3px] border-white/20 border-t-primary" />
            {displayStatus && (
              <p className="rounded-full bg-black/75 px-3.5 py-1 text-xs font-medium text-white/90 backdrop-blur-sm sm:text-sm">
                {displayStatus}
              </p>
            )}
            {(slowBuffering || isOffline) && (lighterOption || canTryBackup) && (
              <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2">
                {lighterOption && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      const v = video.current;
                      if (v && Number.isFinite(v.currentTime) && v.currentTime > 1) {
                        lastKnownTimeRef.current = v.currentTime;
                      }
                      setStatusMessage(`Switching to ${lighterOption.label}…`);
                      setSelectedExternalQualityUrl(lighterOption.url);
                      setAutoStepDownUrl(null);
                    }}
                    className="rounded-full border border-white/25 bg-black/80 px-3 py-1.5 text-xs font-semibold text-white transition hover:border-primary hover:bg-black"
                  >
                    Switch to {lighterOption.label}
                  </button>
                )}
                {canTryBackup && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      const v = video.current;
                      if (v && Number.isFinite(v.currentTime) && v.currentTime > 1) {
                        lastKnownTimeRef.current = v.currentTime;
                      }
                      setStatusMessage("Trying backup server…");
                      setFallbackIndex((idx) => idx + 1);
                    }}
                    className="rounded-full border border-white/25 bg-black/80 px-3 py-1.5 text-xs font-semibold text-white transition hover:border-primary hover:bg-black"
                  >
                    Try backup server
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* Center touch controls overlay (mobile-friendly quick Play/Pause and ±10s when UI is revealed) */}
      {!isMini && !error && !locked && !autoplayBlocked && !loading && (
        <div
          className={cn(
            "pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-7 transition-opacity duration-200 sm:hidden",
            showUi ? "opacity-100" : "opacity-0",
          )}
        >
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); skip(-10); }}
            aria-label="Back 10 seconds"
            className={cn(
              "flex size-12 items-center justify-center rounded-full bg-black/60 text-white active:scale-95",
              showUi ? "pointer-events-auto" : "pointer-events-none",
            )}
          >
            <RotateCcw className="size-6" />
          </button>
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); toggle(); }}
            aria-label={uiPlaying ? "Pause" : "Play"}
            className={cn(
              "flex size-16 items-center justify-center rounded-full bg-primary/90 text-white shadow-lg active:scale-95",
              showUi ? "pointer-events-auto" : "pointer-events-none",
            )}
          >
            {uiPlaying ? <Pause className="size-8 fill-current" /> : <Play className="ml-0.5 size-8 fill-current" />}
          </button>
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); skip(10); }}
            aria-label="Forward 10 seconds"
            className={cn(
              "flex size-12 items-center justify-center rounded-full bg-black/60 text-white active:scale-95",
              showUi ? "pointer-events-auto" : "pointer-events-none",
              isFreePreview && "opacity-60",
            )}
          >
            <RotateCw className="size-6" />
          </button>
        </div>
      )}

      {!isMini && error && !locked && (() => {
        const currentRes = activeQualityObj?.resolution ?? 1080;
        const lighterOption =
          qualitySources && qualitySources.length > 1
            ? [...qualitySources]
                .filter((q) => q.resolution > 0 && q.resolution < currentRes && q.url !== activeSrc)
                .sort((a, b) => b.resolution - a.resolution)[0] ?? null
            : null;
        const hasBackup = !activeAltAudioId && orderedFallbacks.length > 0;
        return (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-black/88 p-6 text-center">
            <p className="max-w-md text-sm font-medium text-white/95 sm:text-base">
              {isOffline
                ? "You appear to be offline. Check your connection and retry."
                : error}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={handleRetryPlayback}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
              >
                <RefreshCw className="size-4" /> Retry playback
              </button>
              {lighterOption && (
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setStatusMessage(`Switching to ${lighterOption.label}…`);
                    setLoading(true);
                    setSelectedExternalQualityUrl(lighterOption.url);
                    setAutoStepDownUrl(null);
                  }}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-white/25 bg-white/10 px-4 py-2 text-sm font-semibold text-white transition hover:bg-white/20"
                >
                  Play in {lighterOption.label}
                </button>
              )}
              {hasBackup && (
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setStatusMessage("Trying backup server…");
                    setLoading(true);
                    setFallbackIndex((idx) => (idx + 1 < orderedFallbacks.length ? idx + 1 : 0));
                    setReloadNonce((n) => n + 1);
                  }}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-white/25 bg-white/10 px-4 py-2 text-sm font-semibold text-white transition hover:bg-white/20"
                >
                  Try backup server
                </button>
              )}
            </div>
            {!isOffline && !dataSaverActive && (
              <button
                type="button"
                onClick={() => {
                  setDataSaverMode("on");
                  toast.success("Data-Saver mode enabled (lighter video & images).");
                  handleRetryPlayback();
                }}
                className="text-xs text-white/70 underline decoration-white/30 underline-offset-4 transition hover:text-white"
              >
                On a slow network? Enable Data-Saver &amp; retry
              </button>
            )}
          </div>
        );
      })()}

      {!isMini && autoplayMuted && muted && !error && !locked && (
        <button
          type="button"
          data-testid="tap-to-unmute-btn"
          onClick={(e) => {
            e.stopPropagation();
            handleUnmute();
            poke();
          }}
          style={{ top: "max(4rem, calc(env(safe-area-inset-top) + 3.5rem))", left: "max(0.75rem, env(safe-area-inset-left))" }}
          className="absolute z-20 inline-flex min-h-[40px] items-center gap-2 rounded-full border border-white/20 bg-black/80 px-3.5 py-2 text-xs font-semibold text-white shadow-lg backdrop-blur-sm transition hover:bg-black/95 sm:text-sm"
        >
          <VolumeX className="size-4 text-primary" />
          <span>Tap to unmute</span>
        </button>
      )}

      {!isMini && (audioLostBanner || audioRecovering) && !error && !locked && (
        <div
          role="status"
          data-testid="audio-recovery-banner"
          style={{ top: "max(4rem, calc(env(safe-area-inset-top) + 3.5rem))" }}
          className="absolute left-1/2 z-20 flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 items-center gap-2 rounded-xl border border-amber-400/35 bg-black/88 px-3 py-2 text-xs text-white shadow-xl backdrop-blur-md sm:gap-3 sm:px-4 sm:text-sm"
        >
          <AlertCircle className="size-4 shrink-0 text-amber-400" />
          <span className="truncate">
            {audioRecovering ? "Restoring audio…" : "No sound detected on this stream."}
          </span>
          {!audioRecovering && (
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  recoverAudioPipeline("manual", false);
                }}
                className="rounded-md bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground transition hover:bg-primary/90"
              >
                Fix audio
              </button>
              {alternateAudioSources && alternateAudioSources.length > 0 && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    const nextId = activeAltAudioId ? "primary" : `alt-${alternateAudioSources[0]!.id}`;
                    handleSelectAudioOption(nextId);
                  }}
                  className="rounded-md border border-white/20 bg-white/10 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-white/20"
                >
                  {activeAltAudioId ? "Default audio" : alternateAudioSources[0]!.label}
                </button>
              )}
              <button
                type="button"
                aria-label="Dismiss audio warning"
                onClick={(e) => {
                  e.stopPropagation();
                  setAudioLostBanner(false);
                }}
                className="rounded p-1 text-white/70 hover:bg-white/10 hover:text-white"
              >
                <X className="size-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {!isMini && previewLeft !== null && !locked && (
        <div
          style={{ top: "max(4rem, calc(env(safe-area-inset-top) + 3.5rem))", right: "max(0.75rem, env(safe-area-inset-right))" }}
          className="absolute z-20 max-w-[calc(100vw-1.5rem)] truncate rounded-full border border-border/80 bg-surface/90 px-2.5 py-1 text-[11px] shadow-card sm:px-3 sm:py-1.5 sm:text-xs"
        >
          Free preview · <span className="tabular-nums font-medium">{fmt(previewLeft)}</span> left ·{" "}
          <Link to="/plans" className="font-semibold text-primary hover:underline">Subscribe</Link>
        </div>
      )}

      {!isMini && locked && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/92 p-4 sm:p-6">
          <SubscriptionRequiredModal
            title={title}
            backTo={backTo}
            onMaybeLater={() => void handleBack()}
          />
        </div>
      )}

      {showUpNextOffer && (
        <div className="absolute bottom-24 left-3 right-3 z-20 animate-fade-up rounded-xl border border-border/80 bg-surface/95 p-4 shadow-card sm:bottom-28 sm:left-auto sm:right-6 sm:max-w-xs">
          <p className="text-xs font-medium text-muted-foreground">Up next</p>
          <p className="mb-3 truncate font-display text-xl sm:text-2xl">{next?.label ?? nextHref?.label}</p>
          {next ? (
            <Link
              to="/watch/episode/$id"
              params={{ id: next.episodeId }}
              replace
              onClick={() => save(true, true)}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground sm:w-auto"
            >
              <SkipForward className="size-4" /> Play next episode
            </Link>
          ) : nextHref ? (
            <Link
              to={nextHref.href}
              replace
              onClick={() => save(true, true)}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground sm:w-auto"
            >
              <SkipForward className="size-4" /> Play next episode
            </Link>
          ) : null}
        </div>
      )}

      {/* Top bar (respects iPhone notch / Dynamic Island / landscape safe-area insets) */}
      {!isMini && (
      <div
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        className={cn(
          "ms-player-safe-top absolute inset-x-0 top-0 z-20 flex items-center gap-2 bg-gradient-to-b from-black/90 via-black/45 to-transparent pb-6 transition-opacity duration-200 sm:gap-4",
          showUi ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        <button
          type="button"
          onClick={handleBack}
          aria-label="Back"
          className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-white transition hover:bg-white/15 active:scale-95 active:bg-white/20"
        >
          <ArrowLeft className="size-5 sm:size-6" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {isLive && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-bold tracking-wider text-white uppercase">
                <span className="size-1.5 animate-pulse rounded-full bg-white" />
                LIVE
              </span>
            )}
            <p className="truncate font-display text-xl leading-none text-white sm:text-2xl md:text-3xl">{title}</p>
          </div>
          {subtitle && <p className="truncate text-xs text-white/75 sm:text-sm">{subtitle}</p>}
        </div>
        {headerActions}
        {downloadTarget && !preview && (
          <DownloadButton {...downloadTarget} compact />
        )}
        {directDownload && !preview && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const safeFilename = /\.mp4$/i.test(directDownload.filename)
                ? directDownload.filename
                : `${directDownload.filename.replace(/\.[a-z0-9]{1,5}$/i, "") || "moviestream-video"}.mp4`;
              const dlUrl =
                directDownload.url.startsWith("/api/download") &&
                !directDownload.url.includes("attachment=1")
                  ? `${directDownload.url}${directDownload.url.includes("?") ? "&" : "?"}attachment=1`
                  : directDownload.url;
              triggerBrowserSave(dlUrl, safeFilename);
              toast.success(`Saving to device files — ${safeFilename}`);
            }}
            aria-label={`Download ${directDownload.filename}`}
            title={`Download ${directDownload.filename}`}
            className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-white/20 bg-white/10 px-3 text-xs font-semibold text-white backdrop-blur-sm transition hover:bg-white/20 active:scale-95"
          >
            <Download className="size-4" />
            <span className="hidden sm:inline">Download</span>
          </button>
        )}
        {onMinimize && !locked && (
          <button
            type="button"
            onClick={() => void handleEnterMiniPlayer()}
            aria-label="Minimize to mini-player"
            title="Minimize player (I)"
            className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full text-white transition hover:bg-white/15 active:scale-95"
          >
            <PictureInPicture2 className="size-5" />
          </button>
        )}
      </div>
      )}

      {/* Bottom controls (respects home indicator & landscape safe-area insets, 44px touch targets) */}
      {!isMini && (
      <div
        className={cn(
          "ms-player-safe-bottom absolute inset-x-0 bottom-0 z-20 space-y-2 bg-gradient-to-t from-black/95 via-black/60 to-transparent pt-10 transition-opacity duration-200 sm:space-y-3 sm:pt-14",
          showUi && !locked ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        <div className="relative py-1">
          <div
            className="pointer-events-none absolute inset-y-0 left-0 my-auto h-1 rounded-full bg-white/30"
            style={{ width: `${duration ? (buffered / duration) * 100 : 0}%` }}
          />
          <Slider
            value={[time]}
            max={duration || 1}
            step={1}
            onValueChange={([v = 0]) => {
              seekTo(v);
              poke();
            }}
            aria-label="Playback progress"
          />
        </div>
        <div className="flex min-w-0 items-center gap-0.5 text-white sm:gap-1.5 md:gap-3">
          <button
            type="button"
            onClick={toggle}
            aria-label={uiPlaying ? "Pause" : "Play"}
            className="flex size-10 shrink-0 items-center justify-center rounded-full hover:bg-white/15 active:bg-white/20"
          >
            {uiPlaying ? <Pause className="size-5 fill-current sm:size-6" /> : <Play className="size-5 fill-current sm:size-6" />}
          </button>
          <button
            type="button"
            onClick={() => skip(-10)}
            aria-label="Back 10 seconds"
            className="hidden size-9 shrink-0 items-center justify-center rounded-full hover:bg-white/15 sm:flex"
          >
            <RotateCcw className="size-5" />
          </button>
          <button
            type="button"
            onClick={() => skip(10)}
            aria-label="Forward 10 seconds"
            className={cn("hidden size-9 shrink-0 items-center justify-center rounded-full hover:bg-white/15 sm:flex", isFreePreview && "opacity-60")}
          >
            <RotateCw className="size-5" />
          </button>
          <div className="group/vol flex shrink-0 items-center">
            <button
              type="button"
              onClick={() => {
                if (muted || volume === 0) {
                  handleUnmute();
                } else {
                  setMuted(true);
                }
                poke();
              }}
              aria-label={muted ? "Unmute" : "Mute"}
              className="flex size-10 items-center justify-center rounded-full hover:bg-white/15 active:bg-white/20 sm:size-9"
            >
              {muted || volume === 0 ? <VolumeX className="size-5" /> : <Volume2 className="size-5" />}
            </button>
            <div className="hidden overflow-hidden transition-all md:block md:w-24">
              <Slider
                value={[muted ? 0 : volume]}
                max={1}
                step={0.05}
                onValueChange={([v = 0]) => {
                  setVolume(v);
                  setMuted(v === 0);
                  if (v > 0) setAutoplayMuted(false);
                }}
                aria-label="Volume"
                className="w-20"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                handleCycleAudioBoost();
                poke();
              }}
              disabled={corsBlockedForOrigin}
              aria-label={`Sound boost ${audioBoostActive ? formatAudioBoostPercent(audioBoost) : "off"}`}
              title={
                corsBlockedForOrigin
                  ? "Sound boost unavailable on this server"
                  : audioBoostActive
                    ? `Sound boost ${formatAudioBoostPercent(audioBoost)} (click to change)`
                    : "Boost quiet movie sound (up to 300%)"
              }
              className={cn(
                "ml-0.5 inline-flex h-7 shrink-0 items-center justify-center rounded-md px-1.5 text-[11px] font-semibold tabular-nums transition sm:h-7 sm:px-2",
                corsBlockedForOrigin
                  ? "cursor-not-allowed text-white/35"
                  : audioBoostActive
                    ? "bg-primary/20 text-primary hover:bg-primary/30"
                    : "text-white/70 hover:bg-white/15 hover:text-white",
              )}
            >
              {audioBoostActive ? formatAudioBoostPercent(audioBoost) : "Boost"}
            </button>
          </div>
          <span className="ml-1 min-w-0 truncate text-xs tabular-nums text-white/80 md:text-sm">
            {isLive ? "LIVE" : `${fmt(time)} / ${fmt(duration)}`}
          </span>

          <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
            {next && !isFreePreview && (
              <Link
                to="/watch/episode/$id"
                params={{ id: next.episodeId }}
                replace
                onClick={() => save(true, true)}
                aria-label="Next episode"
                className="flex size-10 items-center justify-center rounded-full hover:bg-white/15 sm:size-9"
              >
                <SkipForward className="size-5" />
              </Link>
            )}
            {!next && nextHref && !isFreePreview && (
              <Link
                to={nextHref.href}
                replace
                onClick={() => save(true, true)}
                aria-label="Next episode"
                className="flex size-10 items-center justify-center rounded-full hover:bg-white/15 sm:size-9"
              >
                <SkipForward className="size-5" />
              </Link>
            )}
            {subs.length > 0 && (
              <DropdownMenu onOpenChange={handleMenuOpenChange}>
                <DropdownMenuTrigger
                  aria-label="Subtitles"
                  className={cn("flex size-10 items-center justify-center rounded-full hover:bg-white/15 sm:size-9", sub !== "off" && "text-primary")}
                >
                  <Captions className="size-5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent container={wrap.current} align="end" className="max-h-72 w-56 overflow-y-auto">
                  <DropdownMenuLabel>Subtitles</DropdownMenuLabel>
                  <DropdownMenuRadioGroup value={sub} onValueChange={setSub}>
                    <DropdownMenuRadioItem value="off">Off</DropdownMenuRadioItem>
                    {subs.map((s) => <DropdownMenuRadioItem key={s.id} value={s.id}>{s.label}</DropdownMenuRadioItem>)}
                  </DropdownMenuRadioGroup>
                  {sub !== "off" && (subtitleTracks?.length ?? 0) > 0 && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuLabel>Subtitle Delay ({subDelaySec}s)</DropdownMenuLabel>
                      <div className="flex items-center justify-between gap-2 px-2 py-1.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.preventDefault();
                            setSubDelaySec((d) => Math.max(0, Number((d - 0.5).toFixed(1))));
                          }}
                          className="rounded border border-border px-2 py-0.5 text-xs hover:bg-accent"
                        >
                          -0.5s
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.preventDefault();
                            setSubDelaySec(0);
                          }}
                          className="text-xs text-muted-foreground hover:text-foreground"
                        >
                          Reset
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.preventDefault();
                            setSubDelaySec((d) => Math.min(15, Number((d + 0.5).toFixed(1))));
                          }}
                          className="rounded border border-border px-2 py-0.5 text-xs hover:bg-accent"
                        >
                          +0.5s
                        </button>
                      </div>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <DropdownMenu onOpenChange={handleMenuOpenChange}>
              <DropdownMenuTrigger
                aria-label="Settings"
                className="flex size-10 items-center justify-center rounded-full hover:bg-white/15 sm:size-9"
              >
                <Settings className="size-5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent container={wrap.current} align="end" className="w-52">
                <DropdownMenuLabel>Quality</DropdownMenuLabel>
                {qualitySources && qualitySources.length > 0 && levels.length === 0 ? (
                  <DropdownMenuRadioGroup
                    value={selectedExternalQualityUrl ?? "auto"}
                    onValueChange={(nextVal) => {
                      const v = video.current;
                      if (v && Number.isFinite(v.currentTime) && v.currentTime > 0) {
                        lastKnownTimeRef.current = v.currentTime;
                      }
                      setSelectedExternalQualityUrl(nextVal === "auto" ? null : nextVal);
                    }}
                  >
                    <DropdownMenuRadioItem value="auto">
                      <span className="flex w-full items-center justify-between gap-2">
                        <span>
                          Auto{activeQualityObj?.resolution ? ` (${activeQualityObj.resolution}p)` : ""}
                        </span>
                      </span>
                    </DropdownMenuRadioItem>
                    {qualitySources.map((q) => (
                      <DropdownMenuRadioItem key={`${q.resolution}-${q.url}`} value={q.url}>
                        <span className="flex w-full items-center justify-between gap-2">
                          <span>{q.label}</span>
                          {q.sizeMb ? (
                            <span className="text-[10px] text-muted-foreground">
                              {q.sizeMb >= 1024 ? `${(q.sizeMb / 1024).toFixed(1)} GB` : `${Math.round(q.sizeMb)} MB`}
                            </span>
                          ) : null}
                        </span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                ) : (
                  <DropdownMenuRadioGroup value={quality} onValueChange={setQuality}>
                    <DropdownMenuRadioItem value="-1">
                      Auto{autoHlsHeight ? ` (${autoHlsHeight}p)` : ""}
                    </DropdownMenuRadioItem>
                    {levels.map((l) => (
                      <DropdownMenuRadioItem key={l.index} value={String(l.index)}>
                        {l.height >= 2160 ? `${l.height}p 4K` : `${l.height}p${l.height >= 720 ? " HD" : ""}`}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                )}
                {(audioTracks.length > 1 || (alternateAudioSources && alternateAudioSources.length > 0)) && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel>Audio</DropdownMenuLabel>
                    <DropdownMenuRadioGroup value={selectedAudioTrack} onValueChange={handleSelectAudioOption}>
                      {audioTracks.length > 1 ? (
                        audioTracks.map((t) => (
                          <DropdownMenuRadioItem key={t.id} value={t.id}>
                            {t.label}
                          </DropdownMenuRadioItem>
                        ))
                      ) : (
                        <>
                          <DropdownMenuRadioItem value="primary">Default Audio</DropdownMenuRadioItem>
                          {alternateAudioSources?.map((alt) => (
                            <DropdownMenuRadioItem key={alt.id} value={`alt-${alt.id}`}>
                              {alt.label}
                            </DropdownMenuRadioItem>
                          ))}
                        </>
                      )}
                    </DropdownMenuRadioGroup>
                  </>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuLabel>
                  Sound Boost{corsBlockedForOrigin ? " (Unavailable)" : ""}
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={audioBoostActive ? String(audioBoost) : "1"}
                  onValueChange={(val) => {
                    handleSelectAudioBoost(Number(val));
                  }}
                >
                  {AUDIO_BOOST_LEVELS.map((lvl) => (
                    <DropdownMenuRadioItem
                      key={lvl}
                      value={String(lvl)}
                      disabled={corsBlockedForOrigin && lvl > 1}
                    >
                      {lvl === 1
                        ? "Normal (100%)"
                        : lvl === 1.5
                          ? "150% (Dialogue Boost)"
                          : lvl === 3
                            ? "300% (Max Boost)"
                            : `${Math.round(lvl * 100)}%`}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Speed</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={isFreePreview && Number(rate) > 1 ? "1" : rate} onValueChange={setRate}>
                  {(isFreePreview ? ["0.5", "0.75", "1"] : ["0.5", "0.75", "1", "1.25", "1.5", "2"]).map((r) => (
                    <DropdownMenuRadioItem key={r} value={r}>{r === "1" ? "Normal" : `${r}×`}</DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                {nativePipSupported && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onSelect={() => {
                        void handleToggleNativePip();
                      }}
                    >
                      <ExternalLink className="mr-2 size-4" />
                      {nativePip ? "Exit browser PiP" : "Pop out browser PiP"}
                    </DropdownMenuItem>
                  </>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => {
                    recoverAudioPipeline("manual", false);
                  }}
                >
                  <Volume2 className="mr-2 size-4" />
                  Fix / Reset audio
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <button
              type="button"
              onClick={() => void handleEnterMiniPlayer()}
              aria-label="Picture-in-Picture (browse while watching)"
              title="Picture-in-Picture (I)"
              className="flex size-10 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 active:bg-white/25 sm:size-9 sm:bg-transparent sm:hover:bg-white/15"
            >
              <PictureInPicture2 className="size-5" />
            </button>
            <button
              type="button"
              onClick={() => void toggleFull()}
              aria-label={full ? "Exit fullscreen" : "Enter fullscreen"}
              title={full ? "Exit fullscreen" : "Fullscreen"}
              className="flex size-10 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 active:bg-white/25 sm:size-9 sm:bg-transparent sm:hover:bg-white/15"
            >
              {full ? <Minimize className="size-5" /> : <Maximize className="size-5" />}
            </button>
          </div>
        </div>
      </div>
      )}
    </div>
  );
}
