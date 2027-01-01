import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import {
  clearDirtyWatchHistoryKeys,
  clearGuestWatchHistory,
  computeContinueWatching,
  computeRecentlyWatched,
  getBestLocalResumeSeconds,
  getDirtyWatchHistoryItems,
  hasMergedGuestHistoryForUser,
  markGuestHistoryMergedForUser,
  mergeWatchHistoryItems,
  readGuestWatchHistory,
  readLocalWatchHistory,
  recordLocalWatchProgress,
  removeLocalWatchHistoryItem,
  resetLocalMovieProgress,
  setWatchHistoryStorageUser,
  subscribeWatchHistory,
  writeLocalWatchHistory,
  type WatchCatalogKind,
  type WatchHistoryItem,
} from "@/lib/watch-history";

type ProgressRecordInput = Omit<WatchHistoryItem, "updatedAtMs"> & {
  updatedAtMs?: number;
};

let activeAccessToken: string | null = null;
let activeUserId: string | null = null;

export function setWatchHistoryAuthContext(userId: string | null, accessToken: string | null): void {
  activeUserId = userId;
  activeAccessToken = accessToken;
  setWatchHistoryStorageUser(userId);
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

/**
 * Saves playback progress locally right away (for offline resilience & instant UI updates),
 * then syncs to `/api/watch-history` when authenticated.
 * Uses `keepalive: true` on tab-hide / close / route exit so browser never drops the request.
 */
export function saveWatchProgress(
  input: ProgressRecordInput,
  opts?: { keepalive?: boolean; token?: string | null },
): WatchHistoryItem | null {
  const saved = recordLocalWatchProgress(input);
  if (!saved) return null;

  const token = opts?.token ?? activeAccessToken;
  if (token && activeUserId) {
    void postWatchHistoryApi(token, { action: "upsert", item: saved }, { keepalive: opts?.keepalive }).then(
      (serverItems) => {
        if (serverItems) {
          clearDirtyWatchHistoryKeys([saved.itemKey]);
          const merged = mergeWatchHistoryItems(readLocalWatchHistory(), serverItems);
          writeLocalWatchHistory(merged);
        }
      },
    );
  }
  return saved;
}

export async function removeWatchHistoryItem(
  itemKey: string,
  scope: "continue" | "history",
  tokenOverride?: string | null,
): Promise<void> {
  const updated = removeLocalWatchHistoryItem(itemKey, scope);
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

export async function resetWatchHistoryMovieProgress(
  itemKey: string,
  tokenOverride?: string | null,
): Promise<void> {
  const updated = resetLocalMovieProgress(itemKey);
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
  }
}

export function getResumePositionForKey(itemKey: string): number | null {
  return getBestLocalResumeSeconds(itemKey);
}

/**
 * Mounted once in `__root.tsx` inside `<AuthProvider>`.
 * - Keeps auth token synchronized for imperative keepalive saves.
 * - Merges guest localStorage history into the user's account upon sign-in (monotonic, newest wins).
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
        }, 1200);
        cancelIdle = () => window.clearTimeout(id);
      }
    }

    const onOnline = () => {
      void flushDirtyWatchHistory(accessToken).then(() => {
        if (!cancelled) {
          void fetchRemoteWatchHistory(accessToken).then((remote) => {
            if (!cancelled && remote) {
              writeLocalWatchHistory(mergeWatchHistoryItems(readLocalWatchHistory(), remote));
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

export function useWatchHistory(options?: { catalog?: WatchCatalogKind | "all" }) {
  const { user, session } = useAuth();
  const userId = user?.id ?? null;
  const token = session?.access_token ?? null;
  const catalog = options?.catalog ?? "all";
  const [items, setItems] = useState<WatchHistoryItem[]>([]);

  useEffect(() => {
    setItems(readLocalWatchHistory(userId));
    return subscribeWatchHistory(() => {
      setItems(readLocalWatchHistory(userId));
    });
  }, [userId]);

  const continueWatching = useMemo(
    () => computeContinueWatching(items, { catalog }),
    [items, catalog],
  );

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

  return {
    items,
    continueWatching,
    recentlyWatched,
    removeFromContinue,
    removeFromHistory,
    resetMovieProgress,
  };
}
