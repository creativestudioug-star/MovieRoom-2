// Centralized Watch Now / Play navigation guard hook.
// Checks authentication cleanly before entering protected playback routes:
// - Guests are redirected immediately to /auth while preserving the selected movie ID & destination.
// - Authenticated users proceed directly to playback with zero extra delay.
// - Never freezes, never leaves buttons permanently disabled, and never triggers preload deadlocks.

import { useCallback, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import {
  buildAuthRedirectSearch,
  savePendingAuthIntent,
  verifyAuthenticatedSession,
} from "@/lib/auth-guard";
import { markPlayClickStart, preconnectKnownVideoCdn } from "@/lib/stream-warm";

export type WatchNavigationTarget =
  | { kind: "movie"; movieId: string; slug: string; title?: string | undefined; startAtBeginning?: boolean | undefined }
  | { kind: "episode"; episodeId: string; title?: string | undefined; startAtBeginning?: boolean | undefined };

export function useWatchGuard() {
  const { user, status } = useAuth();
  const navigate = useNavigate();
  const [checkingKey, setCheckingKey] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const openWatch = useCallback(
    async (target: WatchNavigationTarget) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      markPlayClickStart();
      preconnectKnownVideoCdn();

      const key = target.kind === "movie" ? `movie:${target.slug}` : `episode:${target.episodeId}`;
      const startQs = target.startAtBeginning ? "?start=0" : "";
      const destination =
        target.kind === "movie"
          ? `/watch/${encodeURIComponent(target.slug)}${startQs}`
          : `/watch/episode/${encodeURIComponent(target.episodeId)}${startQs}`;
      const mediaId = target.kind === "movie" ? target.movieId : target.episodeId;

      const goWatch = async () => {
        if (target.kind === "movie") {
          await navigate({
            to: "/watch/$slug",
            params: { slug: target.slug },
            search: target.startAtBeginning ? { start: 0 } : {},
          });
        } else {
          await navigate({
            to: "/watch/episode/$id",
            params: { id: target.episodeId },
            search: target.startAtBeginning ? { start: 0 } : {},
          });
        }
      };

      const goAuth = async () => {
        savePendingAuthIntent({
          redirect: destination,
          movieId: mediaId,
          title: target.title,
        });
        await navigate({
          to: "/auth",
          search: buildAuthRedirectSearch({
            redirect: destination,
            movieId: mediaId,
            title: target.title,
          }),
        });
      };

      try {
        // Fast path: already confirmed signed in
        if (status === "authenticated" && user) {
          await goWatch();
          return;
        }

        // Fast path: already confirmed guest -> go straight to login with zero network wait
        if (status === "unauthenticated" && !user) {
          await goAuth();
          return;
        }

        // Auth is still initializing: show brief inline loading feedback while checking
        setCheckingKey(key);
        const verified = await verifyAuthenticatedSession();
        if (verified.authenticated) {
          await goWatch();
        } else {
          await goAuth();
        }
      } catch {
        toast.error("Couldn't open playback right now. Please try signing in again.");
        try {
          await goAuth();
        } catch {
          // Never leave UI stuck even if navigation fails
        }
      } finally {
        inFlightRef.current = false;
        setCheckingKey(null);
      }
    },
    [status, user, navigate],
  );

  return {
    isAuthenticated: status === "authenticated" && Boolean(user),
    checkingKey,
    openWatch,
  };
}
