import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useRouter } from "@tanstack/react-router";
import { useAuth } from "@/hooks/use-auth";
import type { PlaybackTelemetryContext } from "@/lib/playback-metrics";
import type { StreamAudioSource } from "@/lib/stream.functions";
import type { WatchHistoryItem } from "@/lib/watch-history";
import {
  getPreWatchBrowseHref,
  hasInternalPreviousLocation,
  markPendingScrollRestore,
  normalizeHref,
  performSingleClickBack,
} from "@/lib/nav-history";
import type {
  ExternalQualitySource,
  ExternalSubtitleTrack,
  PreviewBeatAction,
} from "@/components/ms/VideoPlayer";

export type WatchHistorySessionMeta = Omit<
  WatchHistoryItem,
  "positionSeconds" | "durationSeconds" | "updatedAtMs" | "removedFromContinue" | "removedFromHistory"
>;

export type PersistentPlayerSession = {
  /** Stable unique ID for this stream (e.g. "movie:<slug>", "episode:<id>", "axis:<resumeKey>"). */
  sessionId: string;
  src: string;
  fallbackUrl?: string | null | undefined;
  fallbackUrls?: string[] | undefined;
  movieId?: string | undefined;
  externalMovieId?: string | null | undefined;
  alternateAudioSources?: StreamAudioSource[] | undefined;
  qualitySources?: ExternalQualitySource[] | undefined;
  maxAutoResolution?: number | undefined;
  subtitleTracks?: ExternalSubtitleTrack[] | undefined;
  title: string;
  subtitle?: string | undefined;
  poster?: string | undefined;
  startAt?: number | undefined;
  subtitleUrl?: string | null;
  subtitleLabel?: string | null;
  onProgress?: ((position: number, duration: number) => void) | undefined;
  onSourceExpired?: (() => Promise<boolean | void> | boolean | void) | undefined;
  next?: { label: string; episodeId: string } | undefined;
  nextHref?: { label: string; href: string } | undefined;
  preview?:
    | {
        remaining: number;
        beat: (action: PreviewBeatAction) => Promise<{ remaining: number; unlimited: boolean }>;
      }
    | undefined;
  /** Details page fallback (movie or series details page, or "/" if none exists). */
  backTo: string;
  /** Exact watch URL to navigate back to when restoring from mini-player. */
  watchUrl: string;
  /** Exact browse page the user originally came from before opening `/watch/*`. */
  returnBrowseTo: string;
  downloadTarget?: { movieId: string } | { episodeId: string } | undefined;
  directDownload?: { url: string; filename: string } | undefined;
  isLive?: boolean | undefined;
  telemetryContext?: PlaybackTelemetryContext | undefined;
  /** Full metadata used to save rich cross-device & guest watch history. */
  watchHistoryMeta?: WatchHistorySessionMeta | undefined;
};

export type PlayerMode = "full" | "mini";

export type PlayerControllerHandle = {
  flushProgress: (opts?: { keepalive?: boolean }) => void;
  isPlaying: () => boolean;
  isFullscreen: () => boolean;
  exitFullscreen: () => Promise<void>;
  seekToBeginning: () => void;
  getCurrentTime: () => number;
};

type MiniPlayerContextValue = {
  session: PersistentPlayerSession | null;
  mode: PlayerMode;
  /** Starts or attaches to the single persistent video player mounted above routing. */
  openPlayer: (
    nextSession: Omit<PersistentPlayerSession, "returnBrowseTo"> & {
      returnBrowseTo?: string;
      forceStartFromBeginning?: boolean;
    },
  ) => void;
  /** Minimizes the active player into the floating corner mini-player and returns to the prior browse page. */
  minimizePlayer: (opts?: { skipNavigation?: boolean }) => void;
  /** Restores the mini-player seamlessly to full watch mode at the exact same live timestamp. */
  restorePlayer: () => void;
  /** Saves progress and completely stops & closes the persistent video player. */
  closePlayer: (opts?: { navigateBack?: boolean }) => void;
  /** Handles Back from the watch page: exits fullscreen first, minimizes if playing, otherwise closes. */
  handleWatchBack: () => void;
  /** Registers imperative handles from the single mounted VideoPlayer instance. */
  registerController: (handle: PlayerControllerHandle | null) => void;
  /** Legacy compatibility helper (always returns null now since single player never reloads). */
  consumeResumeHandoff: (watchUrl: string) => number | null;
};

const MiniPlayerContext = createContext<MiniPlayerContextValue>({
  session: null,
  mode: "full",
  openPlayer: () => {},
  minimizePlayer: () => {},
  restorePlayer: () => {},
  closePlayer: () => {},
  handleWatchBack: () => {},
  registerController: () => {},
  consumeResumeHandoff: () => null,
});

export function MiniPlayerProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const location = useLocation();
  const { user } = useAuth();
  const [session, setSession] = useState<PersistentPlayerSession | null>(null);
  const [mode, setMode] = useState<PlayerMode>("full");

  const sessionRef = useRef<PersistentPlayerSession | null>(null);
  sessionRef.current = session;
  const modeRef = useRef<PlayerMode>("full");
  modeRef.current = mode;
  const controllerRef = useRef<PlayerControllerHandle | null>(null);
  const explicitExitRef = useRef(false);
  const prevAuthUserIdRef = useRef<string | null>(user?.id ?? null);

  useEffect(() => {
    const nextUserId = user?.id ?? null;
    const prevUserId = prevAuthUserIdRef.current;
    prevAuthUserIdRef.current = nextUserId;
    if (prevUserId && prevUserId !== nextUserId) {
      explicitExitRef.current = true;
      if (controllerRef.current?.isFullscreen()) {
        void controllerRef.current.exitFullscreen();
      }
      setSession(null);
      setMode("full");
    }
  }, [user?.id]);

  const registerController = useCallback((handle: PlayerControllerHandle | null) => {
    controllerRef.current = handle;
  }, []);

  const navigateToReturnTarget = useCallback(
    (targetHref: string) => {
      const safeTarget =
        targetHref && targetHref.startsWith("/") && !targetHref.startsWith("//") && !targetHref.startsWith("/watch")
          ? targetHref
          : "/";
      markPendingScrollRestore(safeTarget);

      // Prefer real browser history.back() when we know the user came from an internal page,
      // so Browser Back, Phone Back, and Minimize/Back stay 100% aligned with zero duplicate entries.
      const currentHref = `${location.pathname}${location.searchStr ?? ""}`;
      if (
        typeof window !== "undefined" &&
        window.history.length > 1 &&
        hasInternalPreviousLocation(currentHref)
      ) {
        performSingleClickBack(safeTarget, (target) => {
          void Promise.resolve(router.navigate({ href: target, replace: true })).catch(() => {
            window.location.assign(target);
          });
        });
        return;
      }

      void Promise.resolve(router.navigate({ href: safeTarget, replace: true })).catch(() => {
        if (typeof window !== "undefined") {
          window.location.assign(safeTarget);
        }
      });
    },
    [location.pathname, location.searchStr, router],
  );

  const openPlayer = useCallback(
    (
      nextInput: Omit<PersistentPlayerSession, "returnBrowseTo"> & {
        returnBrowseTo?: string;
        forceStartFromBeginning?: boolean;
      },
    ) => {
      const current = sessionRef.current;

      // Same video already mounted (e.g. user clicked Restore from mini-player or navigated back to watch route)
      if (current && current.sessionId === nextInput.sessionId) {
        if (nextInput.forceStartFromBeginning) {
          controllerRef.current?.seekToBeginning();
        }
        setSession((prev) =>
          prev && prev.sessionId === nextInput.sessionId
            ? {
                ...prev,
                ...nextInput,
                // Keep original returnBrowseTo so minimizing again still returns to where user started
                returnBrowseTo: prev.returnBrowseTo,
                // Keep original src unless stream explicitly refreshed with a different URL
                src: nextInput.src || prev.src,
              }
            : prev,
        );
        setMode("full");
        return;
      }

      // Starting another movie or episode: save outgoing playback progress FIRST before replacing!
      if (current && current.sessionId !== nextInput.sessionId) {
        controllerRef.current?.flushProgress({ keepalive: true });
      }

      // Preserve returnBrowseTo across consecutive episode switches (e.g. S1E1 -> S1E2 still returns to series/browse page)
      const inheritedReturn =
        current && location.pathname.startsWith("/watch") ? current.returnBrowseTo : undefined;
      const resolvedReturn =
        nextInput.returnBrowseTo ||
        inheritedReturn ||
        getPreWatchBrowseHref(nextInput.backTo);

      setSession({
        ...nextInput,
        returnBrowseTo: resolvedReturn,
      });
      setMode("full");
    },
    [location.pathname],
  );

  const minimizePlayer = useCallback(
    (opts?: { skipNavigation?: boolean }) => {
      const current = sessionRef.current;
      if (!current) return;

      // Save progress immediately on minimize
      controllerRef.current?.flushProgress();

      // Exit fullscreen first if active
      if (controllerRef.current?.isFullscreen()) {
        void controllerRef.current.exitFullscreen();
      }

      setMode("mini");

      if (!opts?.skipNavigation && location.pathname.startsWith("/watch")) {
        const target = current.returnBrowseTo || getPreWatchBrowseHref(current.backTo);
        navigateToReturnTarget(target);
      }
    },
    [location.pathname, navigateToReturnTarget],
  );

  const restorePlayer = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    setMode("full");
    const targetWatchUrl = normalizeHref(current.watchUrl);
    const currentHref = normalizeHref(`${location.pathname}${location.searchStr ?? ""}`);
    if (currentHref !== targetWatchUrl) {
      void Promise.resolve(router.navigate({ href: targetWatchUrl })).catch(() => {
        if (typeof window !== "undefined") {
          window.location.assign(targetWatchUrl);
        }
      });
    }
  }, [location.pathname, location.searchStr, router]);

  const closePlayer = useCallback(
    (opts?: { navigateBack?: boolean }) => {
      const current = sessionRef.current;
      explicitExitRef.current = true;
      controllerRef.current?.flushProgress({ keepalive: true });
      if (controllerRef.current?.isFullscreen()) {
        void controllerRef.current.exitFullscreen();
      }
      setSession(null);
      setMode("full");

      if (opts?.navigateBack && location.pathname.startsWith("/watch")) {
        const target = current?.returnBrowseTo || getPreWatchBrowseHref(current?.backTo || "/");
        navigateToReturnTarget(target);
      }
    },
    [location.pathname, navigateToReturnTarget],
  );

  const handleWatchBack = useCallback(() => {
    const current = sessionRef.current;
    const ctrl = controllerRef.current;

    // Exit fullscreen immediately without blocking or forcing a second Back click
    if (ctrl?.isFullscreen()) {
      void ctrl.exitFullscreen();
    }

    // While video is actively playing on the watch page, pressing Back minimizes instead of closing
    if (current && ctrl?.isPlaying()) {
      minimizePlayer();
      return;
    }

    // Otherwise (paused / ended / error / locked), save progress, close player, and return to prior page
    closePlayer({ navigateBack: true });
  }, [closePlayer, minimizePlayer]);

  // Coordinate browser / phone Back & Forward with the single persistent player:
  // - Leaving `/watch/*` while video is playing automatically switches to mini-player (zero reload!)
  // - Leaving `/watch/*` while paused/ended saves progress and closes cleanly
  // - Returning via Forward/link to the same `/watch/*` URL seamlessly restores full mode!
  useEffect(() => {
    const current = sessionRef.current;
    if (!current) {
      explicitExitRef.current = false;
      return;
    }

    const isOnWatchRoute = location.pathname.startsWith("/watch");
    if (!isOnWatchRoute) {
      if (explicitExitRef.current) {
        explicitExitRef.current = false;
        return;
      }
      if (modeRef.current === "full") {
        if (controllerRef.current?.isPlaying()) {
          controllerRef.current.flushProgress();
          setMode("mini");
        } else {
          controllerRef.current?.flushProgress({ keepalive: true });
          setSession(null);
        }
      }
      return;
    }

    // Back on the exact same watch URL -> restore full mode automatically
    const currentHref = normalizeHref(`${location.pathname}${location.searchStr ?? ""}`);
    const sessionHref = normalizeHref(current.watchUrl);
    if (currentHref === sessionHref && modeRef.current === "mini") {
      setMode("full");
    }
  }, [location.pathname, location.searchStr]);

  const consumeResumeHandoff = useCallback((_watchUrl: string) => null, []);

  const value = useMemo<MiniPlayerContextValue>(
    () => ({
      session,
      mode,
      openPlayer,
      minimizePlayer,
      restorePlayer,
      closePlayer,
      handleWatchBack,
      registerController,
      consumeResumeHandoff,
    }),
    [
      session,
      mode,
      openPlayer,
      minimizePlayer,
      restorePlayer,
      closePlayer,
      handleWatchBack,
      registerController,
      consumeResumeHandoff,
    ],
  );

  return <MiniPlayerContext.Provider value={value}>{children}</MiniPlayerContext.Provider>;
}

export function useMiniPlayer(): MiniPlayerContextValue {
  return useContext(MiniPlayerContext);
}

/** Checks whether the browser supports native Picture-in-Picture on `<video>`. */
export function isNativePictureInPictureSupported(videoEl?: HTMLVideoElement | null): boolean {
  if (typeof document === "undefined") return false;
  const doc = document as Document & { pictureInPictureEnabled?: boolean };
  if (!doc.pictureInPictureEnabled) return false;
  const v = videoEl as (HTMLVideoElement & { disablePictureInPicture?: boolean }) | null | undefined;
  if (v && v.disablePictureInPicture) return false;
  return typeof HTMLVideoElement !== "undefined" && "requestPictureInPicture" in HTMLVideoElement.prototype;
}

export function isVideoInNativePictureInPicture(videoEl?: HTMLVideoElement | null): boolean {
  if (typeof document === "undefined" || !videoEl) return false;
  const doc = document as Document & { pictureInPictureElement?: Element | null };
  return doc.pictureInPictureElement === videoEl;
}

export async function toggleNativePictureInPicture(videoEl: HTMLVideoElement): Promise<boolean> {
  const doc = document as Document & {
    pictureInPictureElement?: Element | null;
    exitPictureInPicture?: () => Promise<void>;
  };
  const v = videoEl as HTMLVideoElement & {
    requestPictureInPicture?: () => Promise<unknown>;
  };

  if (doc.pictureInPictureElement === videoEl && typeof doc.exitPictureInPicture === "function") {
    await doc.exitPictureInPicture();
    return false;
  }
  if (typeof v.requestPictureInPicture === "function") {
    await v.requestPictureInPicture();
    return true;
  }
  throw new Error("Picture-in-Picture is not supported in this browser");
}
