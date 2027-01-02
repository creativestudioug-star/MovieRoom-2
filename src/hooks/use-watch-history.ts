import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { getContinueWatchingFn } from "@/lib/continue-watching.functions";
import {
  clearAllLocalWatchHistoryItems,
  clearDirtyWatchHistoryKeys,
  clearGuestWatchHistory,
  computeContinueWatching,
  computeRecentlyWatched,
  DEFAULT_CONTINUE_WATCHING_LIMIT,
  getBestLocalResumeSeconds,
  getDirtyWatchHistoryItems,
  hasMergedGuestHistoryForUser,
  markGuestHistoryMergedForUser,
  markLocalWatchHistoryFinished,
  mergeWatchHistoryItems,
  readGuestWatchHistory,
  readLocalWatchHistory,
  recordLocalWatchProgress,
  removeLocalWatchHistoryItem,
  resetLocalMovieProgress,
  resolveTitleProgressState,
  setWatchHistoryStorageUser,
  subscribeWatchHistory,
  unhideLocalWatchHistoryItem,
  writeLocalWatchHistory,
  type ContinueWatchingEntry,
  type SeriesEpisodeRef,
  type TitleProgressState,
  type WatchCatalogKind,
  type WatchHistoryItem,
  type WatchMediaType,
} from "@/lib/watch-history";

type ProgressRecordInput = Omit<WatchHistoryItem, "updatedAtMs"> & {
  updatedAtMs?: number;
};

let activeAccessToken: string | null = null;
let activeUserId: string | null = null;

// Short-lived in-memory cache for server Continue Watching responses so navigating
// across Home / Movies / Series never delays first paint or spams duplicate calls.
const SERVER_CW_CACHE_TTL_MS = 60_000;
const serverContinueCache = new Map<
  string,
  { fetchedAt: number; entries: ContinueWatchingEntry[] }
>();
const serverContinueInFlight = new Map<string, Promise<ContinueWatchingEntry[] | null>>();
const CW_CACHE_EVENT = "ms:continue-watching:cache";

function emitContinueCacheChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(CW_CACHE_EVENT));
  } catch {
    // Ignore dispatch errors
  }
}

export function invalidateContinueWatchingCache(): void {
  serverContinueCache.clear();
  emitContinueCacheChanged();
}

export function setWatchHistoryAuthContext(userId: string | null, accessToken: string | null): void {
  if (activeUserId !== userId) {
    serverContinueCache.clear();
  }
  activeUserId = userId;
  activeAccessToken = accessToken;
  setWatchHistoryStorageUser(userId);
}

const pendingRetryTimers = new Set<number>();

function scheduleRetry(fn: () => void, attempt: number): void {
  if (typeof window === "undefined" || attempt > 3) return;
  const delayMs = Math.min(30_000, 1_500 * 2 ** (attempt - 1));
  const timerId = window.setTimeout(() => {
    pendingRetryTimers.delete(timerId);
    fn();
  }, delayMs);
  pendingRetryTimers.add(timerId);
}

async function postWatchHistoryApi(
  token: string,
  payload: unknown,
  opts?: { keepalive?: boolean },
): Promise<WatchHistoryItem[] | null> {
  if (typeof window === "undefined") return null;
  if (typeof navigator !== "undefined" && navigator.onLine === false && !opts?.keepalive) {
    return null;
  }
  try {
    const res = await fetch("/api/watch-history", {
      method: "POST",
      keepalive: Boolean(opts?.keepalive),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { ok?: boolean; items?: WatchHistoryItem[] };
    return Array.isArray(data.items) ? data.items : null;
  } catch {
    return null;
  }
}

async function fetchRemoteWatchHistory(token: string): Promise<WatchHistoryItem[] | null> {
  if (typeof window === "undefined") return null;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return null;
  try {
    const res = await fetch("/api/watch-history", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { ok?: boolean; items?: WatchHistoryItem[] };
    return Array.isArray(data.items) ? data.items : null;
  } catch {
    return null;
  }
}

function sendUpsertWithRetry(
  token: string,
  saved: WatchHistoryItem,
  opts: { keepalive?: boolean | undefined; attempt?: number },
): void {
  const attempt = opts.attempt ?? 1;
  void postWatchHistoryApi(
    token,
    { action: "upsert", item: saved },
    { keepalive: Boolean(opts.keepalive) },
  ).then((serverItems) => {
    if (serverItems) {
      clearDirtyWatchHistoryKeys([saved.itemKey]);
      const merged = mergeWatchHistoryItems(readLocalWatchHistory(), serverItems);
      writeLocalWatchHistory(merged);
      invalidateContinueWatchingCache();
      return;
    }
    if (!opts.keepalive && attempt < 3 && typeof navigator !== "undefined" && navigator.onLine !== false) {
      scheduleRetry(() => {
        if (activeAccessToken && activeUserId) {
          sendUpsertWithRetry(activeAccessToken, saved, { attempt: attempt + 1 });
        }
      }, attempt);
    }
  });
}

/**
 * Saves playback progress locally right away (for offline resilience & instant UI updates),
 * then syncs to `/api/watch-history` asynchronously when authenticated (never blocks playback).
 * Retries transient network errors with exponential backoff and uses `keepalive: true` on unload.
 */
export function saveWatchProgress(
  input: ProgressRecordInput,
  opts?: { keepalive?: boolean; token?: string | null },
): WatchHistoryItem | null {
  const saved = recordLocalWatchProgress(input);
  if (!saved) return null;

  invalidateContinueWatchingCache();

  const token = opts?.token ?? activeAccessToken;
  if (token && activeUserId) {
    sendUpsertWithRetry(token, saved, { keepalive: opts?.keepalive, attempt: 1 });
  }
  return saved;
}

export async function removeWatchHistoryItem(
  itemKey: string,
  scope: "continue" | "history",
  tokenOverride?: string | null,
): Promise<void> {
  const updated = removeLocalWatchHistoryItem(itemKey, scope);
  invalidateContinueWatchingCache();
  const token = tokenOverride ?? activeAccessToken;
  if (!token || !activeUserId) return;

  const serverItems = await postWatchHistoryApi(token, {
    action: "remove",
    itemKey,
    scope,
    updatedAtMs: updated?.updatedAtMs ?? Date.now(),
  });
  if (serverItems) {
    clearDirtyWatchHistoryKeys([itemKey]);
    const merged = mergeWatchHistoryItems(readLocalWatchHistory(), serverItems);
    writeLocalWatchHistory(merged);
  }
}

export async function unhideWatchHistoryItem(
  itemKey: string,
  tokenOverride?: string | null,
): Promise<void> {
  const updated = unhideLocalWatchHistoryItem(itemKey);
  invalidateContinueWatchingCache();
  const token = tokenOverride ?? activeAccessToken;
  if (!token || !activeUserId) return;

  const serverItems = await postWatchHistoryApi(token, {
    action: "unhide",
    itemKey,
    updatedAtMs: updated?.updatedAtMs ?? Date.now(),
  });
  if (serverItems) {
    clearDirtyWatchHistoryKeys([itemKey]);
    const merged = mergeWatchHistoryItems(readLocalWatchHistory(), serverItems);
    writeLocalWatchHistory(merged);
  }
}

export async function markWatchHistoryFinished(
  itemKey: string,
  tokenOverride?: string | null,
): Promise<void> {
  const updated = markLocalWatchHistoryFinished(itemKey);
  invalidateContinueWatchingCache();
  const token = tokenOverride ?? activeAccessToken;
  if (!token || !activeUserId || !updated) return;

  const serverItems = await postWatchHistoryApi(token, {
    action: "mark-watched",
    itemKey,
    updatedAtMs: updated.updatedAtMs,
  });
  if (serverItems) {
    clearDirtyWatchHistoryKeys([itemKey]);
    const merged = mergeWatchHistoryItems(readLocalWatchHistory(), serverItems);
    writeLocalWatchHistory(merged);
  }
}

export async function resetWatchHistoryMovieProgress(
  itemKey: string,
  tokenOverride?: string | null,
): Promise<void> {
  const updated = resetLocalMovieProgress(itemKey);
  invalidateContinueWatchingCache();
  if (!updated) return;
  const token = tokenOverride ?? activeAccessToken;
  if (!token || !activeUserId) return;

  const serverItems = await postWatchHistoryApi(token, {
    action: "upsert",
    item: updated,
  });
  if (serverItems) {
    clearDirtyWatchHistoryKeys([itemKey]);
    const merged = mergeWatchHistoryItems(readLocalWatchHistory(), serverItems);
    writeLocalWatchHistory(merged);
  }
}

export async function clearAllWatchHistory(tokenOverride?: string | null): Promise<void> {
  clearAllLocalWatchHistoryItems();
  invalidateContinueWatchingCache();
  const token = tokenOverride ?? activeAccessToken;
  if (!token || !activeUserId) return;

  const serverItems = await postWatchHistoryApi(token, {
    action: "clear-all",
  });
  if (serverItems) {
    writeLocalWatchHistory(serverItems);
  }
}

export async function flushDirtyWatchHistory(tokenOverride?: string | null): Promise<void> {
  const token = tokenOverride ?? activeAccessToken;
  if (!token || !activeUserId) return;
  const dirty = getDirtyWatchHistoryItems();
  if (dirty.length === 0) return;

  const serverItems = await postWatchHistoryApi(token, {
    action: "merge",
    items: dirty,
  });
  if (serverItems) {
    clearDirtyWatchHistoryKeys(dirty.map((d) => d.itemKey));
    const merged = mergeWatchHistoryItems(readLocalWatchHistory(), serverItems);
    writeLocalWatchHistory(merged);
    invalidateContinueWatchingCache();
  }
}

export function getResumePositionForKey(itemKey: string): number | null {
  return getBestLocalResumeSeconds(itemKey);
}

async function fetchServerContinueWatchingCached(
  userId: string,
  catalog: WatchCatalogKind | "all",
  mediaType: WatchMediaType | "all",
  limit: number,
): Promise<ContinueWatchingEntry[] | null> {
  if (typeof window === "undefined") return null;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return null;

  const cacheKey = `${userId}:${catalog}:${mediaType}:${limit}`;
  const cached = serverContinueCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < SERVER_CW_CACHE_TTL_MS) {
    return cached.entries;
  }

  const inflight = serverContinueInFlight.get(cacheKey);
  if (inflight) return inflight;

  const req = getContinueWatchingFn({
    data: { catalog, mediaType, limit },
  })
    .then((entries) => {
      const safeEntries = Array.isArray(entries) ? entries : [];
      serverContinueCache.set(cacheKey, { fetchedAt: Date.now(), entries: safeEntries });
      return safeEntries;
    })
    .catch(() => null)
    .finally(() => {
      serverContinueInFlight.delete(cacheKey);
    });

  serverContinueInFlight.set(cacheKey, req);
  return req;
}

/**
 * Mounted once in `__root.tsx` inside `<AuthProvider>`.
 * - Keeps auth token synchronized for imperative keepalive saves.
 * - Merges guest localStorage history into the user's account upon sign-in (newest wins).
 * - Fetches cross-device watch history from the database.
 * - Re-syncs any offline-saved progress automatically when connectivity returns (`online` event).
 */
export function WatchHistorySyncBridge() {
  const { user, session } = useAuth();
  const userId = user?.id ?? null;
  const accessToken = session?.access_token ?? null;
  const syncedUserRef = useRef<string | null>(null);

  useEffect(() => {
    setWatchHistoryAuthContext(userId, accessToken);
  }, [userId, accessToken]);

  useEffect(() => {
    if (!userId || !accessToken) {
      syncedUserRef.current = null;
      return;
    }

    let cancelled = false;

    const syncWithServer = async () => {
      const guestItems = readGuestWatchHistory();
      const dirtyItems = getDirtyWatchHistoryItems(userId);
      const needsGuestMerge = !hasMergedGuestHistoryForUser(userId) && guestItems.length > 0;
      const itemsToPush = needsGuestMerge
        ? mergeWatchHistoryItems(guestItems, dirtyItems)
        : dirtyItems;

      let serverItems: WatchHistoryItem[] | null = null;
      if (itemsToPush.length > 0) {
        serverItems = await postWatchHistoryApi(accessToken, {
          action: "merge",
          items: itemsToPush,
        });
        if (!cancelled && serverItems) {
          clearDirtyWatchHistoryKeys(itemsToPush.map((i) => i.itemKey), userId);
          if (needsGuestMerge) {
            markGuestHistoryMergedForUser(userId);
            clearGuestWatchHistory();
          }
        }
      } else {
        serverItems = await fetchRemoteWatchHistory(accessToken);
        if (!cancelled && serverItems && !hasMergedGuestHistoryForUser(userId)) {
          markGuestHistoryMergedForUser(userId);
        }
      }

      if (!cancelled && serverItems) {
        const merged = mergeWatchHistoryItems(readLocalWatchHistory(userId), serverItems);
        writeLocalWatchHistory(merged, userId);
        invalidateContinueWatchingCache();
      }
    };

    let cancelIdle: (() => void) | null = null;
    if (syncedUserRef.current !== userId) {
      syncedUserRef.current = userId;
      const win = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof win.requestIdleCallback === "function") {
        const id = win.requestIdleCallback(() => {
          if (!cancelled) void syncWithServer();
        }, { timeout: 2000 });
        cancelIdle = () => win.cancelIdleCallback?.(id);
      } else {
        const id = window.setTimeout(() => {
          if (!cancelled) void syncWithServer();
        }, 900);
        cancelIdle = () => window.clearTimeout(id);
      }
    }

    const onOnline = () => {
      void flushDirtyWatchHistory(accessToken).then(() => {
        if (!cancelled) {
          void fetchRemoteWatchHistory(accessToken).then((remote) => {
            if (!cancelled && remote) {
              writeLocalWatchHistory(mergeWatchHistoryItems(readLocalWatchHistory(), remote));
              invalidateContinueWatchingCache();
            }
          });
        }
      });
    };

    const onFocus = () => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      void flushDirtyWatchHistory(accessToken);
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      cancelIdle?.();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onFocus);
    };
  }, [userId, accessToken]);

  return null;
}

export function useWatchHistory(options?: {
  catalog?: WatchCatalogKind | "all";
  mediaType?: WatchMediaType | "all";
  limit?: number;
  /** When true, fetches ready-to-draw server list post-first-paint (recommended on Home/Movies/Series rows). */
  useServerList?: boolean;
}) {
  const { user, session } = useAuth();
  const userId = user?.id ?? null;
  const token = session?.access_token ?? null;
  const catalog = options?.catalog ?? "all";
  const mediaType = options?.mediaType ?? "all";
  const limit = options?.limit ?? DEFAULT_CONTINUE_WATCHING_LIMIT;
  const useServerList = Boolean(options?.useServerList);

  const [items, setItems] = useState<WatchHistoryItem[]>([]);
  const [hydratedLocal, setHydratedLocal] = useState(false);
  const [serverEntries, setServerEntries] = useState<ContinueWatchingEntry[] | null>(null);
  const [serverLoading, setServerLoading] = useState(false);
  const [cacheVersion, setCacheVersion] = useState(0);

  useEffect(() => {
    setItems(readLocalWatchHistory(userId));
    setHydratedLocal(true);
    return subscribeWatchHistory(() => {
      setItems(readLocalWatchHistory(userId));
    });
  }, [userId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onCache = () => setCacheVersion((v) => v + 1);
    window.addEventListener(CW_CACHE_EVENT, onCache);
    return () => window.removeEventListener(CW_CACHE_EVENT, onCache);
  }, []);

  // Load ready-to-draw Continue Watching list from the server AFTER first paint
  // so home page render is never slowed, and unpublished titles / newly added episodes stay accurate.
  useEffect(() => {
    if (!useServerList || !userId || !token) {
      setServerEntries(null);
      setServerLoading(false);
      return;
    }

    const cacheKey = `${userId}:${catalog}:${mediaType}:${limit}`;
    const cached = serverContinueCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < SERVER_CW_CACHE_TTL_MS) {
      setServerEntries(cached.entries);
      setServerLoading(false);
      return;
    }

    let cancelled = false;
    setServerLoading(true);
    const rafId = window.requestAnimationFrame(() => {
      const win = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      const runFetch = () => {
        void fetchServerContinueWatchingCached(userId, catalog, mediaType, limit).then((res) => {
          if (cancelled) return;
          if (res !== null) {
            setServerEntries(res);
          }
          setServerLoading(false);
        });
      };
      if (typeof win.requestIdleCallback === "function") {
        win.requestIdleCallback(runFetch, { timeout: 1200 });
      } else {
        window.setTimeout(runFetch, 80);
      }
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [useServerList, userId, token, catalog, mediaType, limit, cacheVersion]);

  const localContinueWatching = useMemo(
    () => computeContinueWatching(items, { catalog, mediaType, limit }),
    [items, catalog, mediaType, limit],
  );

  // Use server-validated entries when available (hides unpublished titles & revives series with new episodes).
  // Reflect instant local removals/hides/mark-watched actions optimistically before the server refresh finishes.
  const continueWatching = useMemo(() => {
    if (useServerList && serverEntries !== null) {
      const hiddenKeys = new Set(
        items
          .filter((i) => i.removedFromContinue || i.hiddenFromRow || i.removedFromHistory)
          .map((i) => i.itemKey),
      );
      const completedKeys = new Set(
        items
          .filter((i) => i.finished)
          .map((i) => i.itemKey),
      );
      const filteredServer = serverEntries.filter(
        (e) =>
          !hiddenKeys.has(e.sourceItemKey) &&
          !hiddenKeys.has(e.itemKey) &&
          !(completedKeys.has(e.sourceItemKey) && !e.isNextEpisodeOffer),
      );
      // Merge any freshly-saved dirty local items that haven't hit the server yet
      const dirtyKeys = new Set(getDirtyWatchHistoryItems(userId).map((d) => d.itemKey));
      if (dirtyKeys.size === 0) return filteredServer.slice(0, limit);
      const serverIds = new Set(filteredServer.map((e) => e.seriesKey || e.sourceItemKey));
      const extras = localContinueWatching.filter(
        (e) => dirtyKeys.has(e.sourceItemKey) && !serverIds.has(e.seriesKey || e.sourceItemKey),
      );
      return [...extras, ...filteredServer]
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
        .slice(0, limit);
    }
    return localContinueWatching;
  }, [useServerList, serverEntries, items, localContinueWatching, userId, limit]);

  const recentlyWatched = useMemo(
    () => computeRecentlyWatched(items, { catalog }),
    [items, catalog],
  );

  const removeFromContinue = useCallback(
    async (itemKey: string) => {
      await removeWatchHistoryItem(itemKey, "continue", token);
    },
    [token],
  );

  const unhideFromContinue = useCallback(
    async (itemKey: string) => {
      await unhideWatchHistoryItem(itemKey, token);
    },
    [token],
  );

  const markAsWatched = useCallback(
    async (itemKey: string) => {
      await markWatchHistoryFinished(itemKey, token);
    },
    [token],
  );

  const removeFromHistory = useCallback(
    async (itemKey: string) => {
      await removeWatchHistoryItem(itemKey, "history", token);
    },
    [token],
  );

  const resetMovieProgress = useCallback(
    async (itemKey: string) => {
      await resetWatchHistoryMovieProgress(itemKey, token);
    },
    [token],
  );

  const startFromBeginning = useCallback(
    async (itemKey: string) => {
      await resetWatchHistoryMovieProgress(itemKey, token);
    },
    [token],
  );

  const clearAllHistory = useCallback(async () => {
    await clearAllWatchHistory(token);
  }, [token]);

  const isLoading = !hydratedLocal || (useServerList && Boolean(userId) && serverEntries === null && serverLoading);

  return {
    items,
    continueWatching,
    recentlyWatched,
    isLoading,
    removeFromContinue,
    unhideFromContinue,
    markAsWatched,
    removeFromHistory,
    resetMovieProgress,
    startFromBeginning,
    clearAllHistory,
  };
}

/**
 * Lightweight hook returning the watched / in-progress state for a single movie, series, or episode.
 * Reads strictly from the shared reactive local store (zero per-card network requests).
 */
export function useWatchProgressForTitle(lookup: {
  itemKey?: string | null | undefined;
  contentId?: string | null | undefined;
  slug?: string | null | undefined;
  detailPath?: string | null | undefined;
  seriesSlug?: string | null | undefined;
  seriesKey?: string | null | undefined;
  mediaType?: "movie" | "series" | "episode" | undefined;
  catalogEpisodes?: readonly SeriesEpisodeRef[] | undefined;
}): TitleProgressState {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const [items, setItems] = useState<WatchHistoryItem[]>([]);

  useEffect(() => {
    setItems(readLocalWatchHistory(userId));
    return subscribeWatchHistory(() => {
      setItems(readLocalWatchHistory(userId));
    });
  }, [userId]);

  const {
    itemKey,
    contentId,
    slug,
    detailPath,
    seriesSlug,
    seriesKey,
    mediaType,
    catalogEpisodes,
  } = lookup;

  return useMemo(
    () =>
      resolveTitleProgressState(items, {
        itemKey: itemKey ?? null,
        contentId: contentId ?? null,
        slug: slug ?? null,
        detailPath: detailPath ?? null,
        seriesSlug: seriesSlug ?? null,
        seriesKey: seriesKey ?? null,
        ...(mediaType !== undefined ? { mediaType } : {}),
        ...(catalogEpisodes !== undefined ? { catalogEpisodes } : {}),
      }),
    [items, itemKey, contentId, slug, detailPath, seriesSlug, seriesKey, mediaType, catalogEpisodes],
  );
}
