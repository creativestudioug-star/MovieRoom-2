// Shared watch-history domain logic, types, and resilient browser localStorage + offline sync store.
// Pure functions here are framework-agnostic and unit-tested.

export const MIN_WATCH_HISTORY_SECONDS = 30;
export const COMPLETION_THRESHOLD_RATIO = 0.95;
export const MAX_LOCAL_HISTORY_ITEMS = 250;

export type WatchMediaType = "movie" | "episode";
export type WatchCatalogKind = "translated" | "non_translated";

export type NextEpisodeMeta = {
  watchUrl: string;
  title: string;
  seasonNumber: number;
  episodeNumber: number;
  episodeId?: string | null;
  thumbnailUrl?: string | null;
};

export type WatchHistoryItem = {
  /** Stable unique identifier per movie or individual episode (e.g. "movie:slug", "episode:uuid", "axis_movie:path", "axis_ep:path:s1e2"). */
  itemKey: string;
  mediaType: WatchMediaType;
  catalog: WatchCatalogKind;
  contentId?: string | null;
  slug?: string | null;
  detailPath?: string | null;
  /** Stable series grouping key for TV shows (e.g. "series:slug" or "axis_series:detailPath"). */
  seriesKey?: string | null;
  seriesSlug?: string | null;
  seriesTitle?: string | null;
  title: string;
  episodeTitle?: string | null;
  posterUrl?: string | null;
  thumbnailUrl?: string | null;
  watchUrl: string;
  detailUrl: string;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  /** Next episode metadata (same season or S(n+1)E1) so Continue Watching automatically offers it at >= 95%. */
  nextEpisode?: NextEpisodeMeta | null;
  positionSeconds: number;
  durationSeconds: number;
  /** Epoch ms from client/server clock; strictly monotonic so older progress never overwrites newer progress. */
  updatedAtMs: number;
  /** True when user explicitly removed this item from Continue Watching (still retained in Recently Watched unless removedFromHistory is true). */
  removedFromContinue?: boolean;
  /** True when user explicitly removed this item from Recently Watched / all history. */
  removedFromHistory?: boolean;
};

export type ContinueWatchingEntry = WatchHistoryItem & {
  progressPercent: number;
  remainingSeconds: number;
  /** True when the previous episode hit >= 95% and this card offers the next episode (same season or next season S(n+1)E1). */
  isNextEpisodeOffer: boolean;
  /** The underlying itemKey to target when the user clicks "Remove" on this Continue Watching card. */
  sourceItemKey: string;
};

export type RecentlyWatchedEntry = WatchHistoryItem & {
  progressPercent: number;
  completed: boolean;
};

const LEGACY_LOCAL_HISTORY_STORAGE_KEY = "ms:watch-history:v2";
const LEGACY_LOCAL_DIRTY_KEYS_STORAGE_KEY = "ms:watch-history:dirty:v2";
const GUEST_HISTORY_STORAGE_KEY = "ms:watch-history:v2:guest";
const GUEST_DIRTY_KEYS_STORAGE_KEY = "ms:watch-history:dirty:v2:guest";
const USER_HISTORY_STORAGE_PREFIX = "ms:watch-history:v2:user:";
const USER_DIRTY_KEYS_STORAGE_PREFIX = "ms:watch-history:dirty:v2:user:";
const LOCAL_GUEST_MERGED_PREFIX = "ms:watch-history:merged-user:";
const WATCH_HISTORY_CHANGE_EVENT = "ms:watch-history:change";

let activeStorageUserId: string | null = null;

function sanitizeUserIdSegment(userId?: string | null): string | null {
  const trimmed = (userId ?? "").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 128);
}

export function getWatchHistoryStorageKey(userId?: string | null): string {
  const uid = sanitizeUserIdSegment(userId);
  return uid ? `${USER_HISTORY_STORAGE_PREFIX}${uid}` : GUEST_HISTORY_STORAGE_KEY;
}

export function getDirtyKeysStorageKey(userId?: string | null): string {
  const uid = sanitizeUserIdSegment(userId);
  return uid ? `${USER_DIRTY_KEYS_STORAGE_PREFIX}${uid}` : GUEST_DIRTY_KEYS_STORAGE_KEY;
}

export function setWatchHistoryStorageUser(userId: string | null): void {
  const next = sanitizeUserIdSegment(userId);
  if (activeStorageUserId === next) return;
  activeStorageUserId = next;
  emitHistoryChanged();
}

export function getWatchHistoryStorageUser(): string | null {
  return activeStorageUserId;
}

function hasControlChars(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function sanitizeInternalPath(raw: string | null | undefined, fallback = "/"): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return fallback;
  // Reject control chars or javascript:/data: smuggling
  if (hasControlChars(trimmed)) return fallback;
  return trimmed.slice(0, 600);
}

export function sanitizeMediaUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  if (hasControlChars(trimmed)) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed.slice(0, 1200);
  if (/^https?:\/\//i.test(trimmed)) return trimmed.slice(0, 1200);
  return null;
}

export function clampNonNegativeSeconds(val: unknown): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(864_000, Math.floor(n));
}

export function computeProgressRatio(positionSeconds: number, durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  if (!Number.isFinite(positionSeconds) || positionSeconds <= 0) return 0;
  return Math.max(0, Math.min(1, positionSeconds / durationSeconds));
}

export function computeProgressPercent(positionSeconds: number, durationSeconds: number): number {
  return Math.round(computeProgressRatio(positionSeconds, durationSeconds) * 100);
}

export function isCompletedProgress(positionSeconds: number, durationSeconds: number): boolean {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return false;
  return computeProgressRatio(positionSeconds, durationSeconds) >= COMPLETION_THRESHOLD_RATIO;
}

export function isEligibleForHistory(positionSeconds: number, durationSeconds: number): boolean {
  if (!Number.isFinite(positionSeconds) || positionSeconds < MIN_WATCH_HISTORY_SECONDS) {
    return false;
  }
  // If duration is known and tiny, still require >= 30s per specification
  void durationSeconds;
  return true;
}

export function formatRemainingTime(remainingSeconds: number): string {
  const sec = Math.max(0, Math.floor(remainingSeconds));
  if (sec < 60) return "< 1m left";
  const totalMinutes = Math.ceil(sec / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m left` : `${hours}h left`;
  }
  return `${totalMinutes}m left`;
}

export function formatEpisodeCode(
  seasonNumber?: number | null,
  episodeNumber?: number | null,
): string | null {
  if (typeof seasonNumber === "number" && seasonNumber >= 1 && typeof episodeNumber === "number" && episodeNumber >= 1) {
    return `S${seasonNumber} · E${episodeNumber}`;
  }
  if (typeof episodeNumber === "number" && episodeNumber >= 1) {
    return `E${episodeNumber}`;
  }
  return null;
}

export function buildMovieItemKey(slugOrId: string): string {
  return `movie:${slugOrId.trim().toLowerCase()}`;
}

export function buildEpisodeItemKey(episodeId: string): string {
  return `episode:${episodeId.trim()}`;
}

export function buildAxisMovieItemKey(detailPath: string): string {
  return `axis_movie:${detailPath.trim()}`;
}

export function buildAxisEpisodeItemKey(
  detailPath: string,
  seasonNumber: number,
  episodeNumber: number,
): string {
  return `axis_ep:${detailPath.trim()}:s${Math.max(1, Math.floor(seasonNumber))}e${Math.max(1, Math.floor(episodeNumber))}`;
}

export function normalizeWatchHistoryItem(raw: WatchHistoryItem): WatchHistoryItem | null {
  const itemKey = (raw.itemKey ?? "").trim().slice(0, 220);
  const title = (raw.title ?? "").trim().slice(0, 220);
  if (!itemKey || !title) return null;

  const mediaType: WatchMediaType = raw.mediaType === "episode" ? "episode" : "movie";
  const catalog: WatchCatalogKind = raw.catalog === "non_translated" ? "non_translated" : "translated";
  const positionSeconds = clampNonNegativeSeconds(raw.positionSeconds);
  const durationSeconds = clampNonNegativeSeconds(raw.durationSeconds);
  const updatedAtMs =
    typeof raw.updatedAtMs === "number" && Number.isFinite(raw.updatedAtMs) && raw.updatedAtMs > 0
      ? Math.floor(raw.updatedAtMs)
      : Date.now();

  let nextEpisode: NextEpisodeMeta | null = null;
  if (raw.nextEpisode && typeof raw.nextEpisode.watchUrl === "string") {
    const cleanNextUrl = sanitizeInternalPath(raw.nextEpisode.watchUrl, "");
    if (cleanNextUrl.startsWith("/watch")) {
      nextEpisode = {
        watchUrl: cleanNextUrl,
        title: (raw.nextEpisode.title ?? "").trim().slice(0, 220) || `Episode ${raw.nextEpisode.episodeNumber}`,
        seasonNumber: Math.max(1, Math.floor(Number(raw.nextEpisode.seasonNumber) || 1)),
        episodeNumber: Math.max(1, Math.floor(Number(raw.nextEpisode.episodeNumber) || 1)),
        episodeId: raw.nextEpisode.episodeId ? String(raw.nextEpisode.episodeId).trim().slice(0, 120) : null,
        thumbnailUrl: sanitizeMediaUrl(raw.nextEpisode.thumbnailUrl),
      };
    }
  }

  return {
    itemKey,
    mediaType,
    catalog,
    contentId: raw.contentId ? String(raw.contentId).trim().slice(0, 120) : null,
    slug: raw.slug ? String(raw.slug).trim().slice(0, 180) : null,
    detailPath: raw.detailPath ? String(raw.detailPath).trim().slice(0, 220) : null,
    seriesKey: raw.seriesKey ? String(raw.seriesKey).trim().slice(0, 220) : null,
    seriesSlug: raw.seriesSlug ? String(raw.seriesSlug).trim().slice(0, 180) : null,
    seriesTitle: raw.seriesTitle ? String(raw.seriesTitle).trim().slice(0, 220) : null,
    title,
    episodeTitle: raw.episodeTitle ? String(raw.episodeTitle).trim().slice(0, 220) : null,
    posterUrl: sanitizeMediaUrl(raw.posterUrl),
    thumbnailUrl: sanitizeMediaUrl(raw.thumbnailUrl),
    watchUrl: sanitizeInternalPath(raw.watchUrl, "/"),
    detailUrl: sanitizeInternalPath(raw.detailUrl, "/"),
    seasonNumber:
      typeof raw.seasonNumber === "number" && Number.isFinite(raw.seasonNumber) && raw.seasonNumber >= 1
        ? Math.floor(raw.seasonNumber)
        : null,
    episodeNumber:
      typeof raw.episodeNumber === "number" && Number.isFinite(raw.episodeNumber) && raw.episodeNumber >= 1
        ? Math.floor(raw.episodeNumber)
        : null,
    nextEpisode,
    positionSeconds,
    durationSeconds,
    updatedAtMs,
    removedFromContinue: Boolean(raw.removedFromContinue),
    removedFromHistory: Boolean(raw.removedFromHistory),
  };
}

/**
 * Strictly monotonic merge: for any matching `itemKey`, the record with the newer `updatedAtMs` wins.
 * Older playback data NEVER overwrites newer progress.
 * When timestamps tie, the item with higher progress (or richer metadata) wins.
 */
export function mergeWatchHistoryItems(
  baseItems: readonly WatchHistoryItem[],
  incomingItems: readonly WatchHistoryItem[],
): WatchHistoryItem[] {
  const byKey = new Map<string, WatchHistoryItem>();

  const apply = (candidate: WatchHistoryItem) => {
    const normalized = normalizeWatchHistoryItem(candidate);
    if (!normalized) return;
    const existing = byKey.get(normalized.itemKey);
    if (!existing) {
      byKey.set(normalized.itemKey, normalized);
      return;
    }
    if (normalized.updatedAtMs > existing.updatedAtMs) {
      // Preserve richer metadata (poster/nextEpisode/seriesTitle) if the newer partial ping lacked it
      byKey.set(normalized.itemKey, {
        ...normalized,
        posterUrl: normalized.posterUrl ?? existing.posterUrl,
        thumbnailUrl: normalized.thumbnailUrl ?? existing.thumbnailUrl,
        nextEpisode: normalized.nextEpisode !== undefined ? normalized.nextEpisode : existing.nextEpisode,
        seriesTitle: normalized.seriesTitle ?? existing.seriesTitle,
        seriesSlug: normalized.seriesSlug ?? existing.seriesSlug,
        seriesKey: normalized.seriesKey ?? existing.seriesKey,
        episodeTitle: normalized.episodeTitle ?? existing.episodeTitle,
      });
      return;
    }
    if (normalized.updatedAtMs === existing.updatedAtMs) {
      const pickIncoming =
        normalized.positionSeconds > existing.positionSeconds ||
        Boolean(normalized.removedFromHistory && !existing.removedFromHistory) ||
        Boolean(normalized.removedFromContinue && !existing.removedFromContinue);
      if (pickIncoming) {
        byKey.set(normalized.itemKey, {
          ...existing,
          ...normalized,
          posterUrl: normalized.posterUrl ?? existing.posterUrl,
          thumbnailUrl: normalized.thumbnailUrl ?? existing.thumbnailUrl,
        });
      }
    }
  };

  for (const item of baseItems) apply(item);
  for (const item of incomingItems) apply(item);

  return [...byKey.values()]
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, MAX_LOCAL_HISTORY_ITEMS);
}

function getEffectiveSeriesGroupKey(item: WatchHistoryItem): string {
  if (item.seriesKey) return item.seriesKey;
  if (item.seriesSlug) return `series:${item.seriesSlug}`;
  if (item.detailPath) return `axis_series:${item.detailPath}`;
  return `series_title:${(item.seriesTitle || item.title).toLowerCase()}`;
}

/**
 * Computes the Continue Watching list following all movie & TV series rules:
 * - Only items watched for >= 30 seconds.
 * - Newest activity first.
 * - Movies: excluded once >= 95% completed (or removed).
 * - TV series: strictly ONE card per series based on the latest activity episode:
 *   - If latest episode < 95%: resume that exact episode & timestamp.
 *   - If latest episode >= 95% and `nextEpisode` exists (same season or S(n+1)E1): offer the next episode.
 *   - If latest episode >= 95% and NO `nextEpisode` exists (final episode completed): omit series from Continue Watching.
 */
export function computeContinueWatching(
  items: readonly WatchHistoryItem[],
  options?: { catalog?: WatchCatalogKind | "all"; limit?: number },
): ContinueWatchingEntry[] {
  const catalogFilter = options?.catalog ?? "all";
  const limit = options?.limit ?? 20;

  const sorted = [...items]
    .filter((item) => catalogFilter === "all" || item.catalog === catalogFilter)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  const results: ContinueWatchingEntry[] = [];
  const seenSeries = new Set<string>();

  for (const item of sorted) {
    if (item.mediaType === "movie") {
      if (item.removedFromHistory || item.removedFromContinue) continue;
      if (!isEligibleForHistory(item.positionSeconds, item.durationSeconds)) continue;
      if (isCompletedProgress(item.positionSeconds, item.durationSeconds)) continue;

      const progressPercent = computeProgressPercent(item.positionSeconds, item.durationSeconds);
      const remainingSeconds =
        item.durationSeconds > 0 ? Math.max(0, item.durationSeconds - item.positionSeconds) : 0;

      results.push({
        ...item,
        progressPercent,
        remainingSeconds,
        isNextEpisodeOffer: false,
        sourceItemKey: item.itemKey,
      });
      continue;
    }

    // TV Series: strictly one card per series determined by the newest episode activity
    const groupKey = getEffectiveSeriesGroupKey(item);
    if (seenSeries.has(groupKey)) continue;

    // Only consider episodes with >= 30s playback (or explicitly removed after >= 30s)
    if (!isEligibleForHistory(item.positionSeconds, item.durationSeconds)) {
      continue;
    }

    // Mark this series as resolved by its most recent eligible episode activity
    seenSeries.add(groupKey);

    if (item.removedFromHistory || item.removedFromContinue) {
      continue;
    }

    const completed = isCompletedProgress(item.positionSeconds, item.durationSeconds);
    if (!completed) {
      const progressPercent = computeProgressPercent(item.positionSeconds, item.durationSeconds);
      const remainingSeconds =
        item.durationSeconds > 0 ? Math.max(0, item.durationSeconds - item.positionSeconds) : 0;
      results.push({
        ...item,
        progressPercent,
        remainingSeconds,
        isNextEpisodeOffer: false,
        sourceItemKey: item.itemKey,
      });
      continue;
    }

    // Episode reached >= 95%: automatically offer the next episode (including S(n+1)E1),
    // or remove series from Continue Watching if final episode is completed.
    if (item.nextEpisode) {
      const next = item.nextEpisode;
      results.push({
        ...item,
        itemKey: next.episodeId
          ? buildEpisodeItemKey(next.episodeId)
          : item.detailPath
            ? buildAxisEpisodeItemKey(item.detailPath, next.seasonNumber, next.episodeNumber)
            : `${item.itemKey}:next`,
        watchUrl: next.watchUrl,
        seasonNumber: next.seasonNumber,
        episodeNumber: next.episodeNumber,
        episodeTitle: next.title,
        thumbnailUrl: next.thumbnailUrl || item.thumbnailUrl || item.posterUrl,
        positionSeconds: 0,
        durationSeconds: 0,
        progressPercent: 0,
        remainingSeconds: 0,
        isNextEpisodeOffer: true,
        sourceItemKey: item.itemKey,
      });
    }
  }

  return results.slice(0, limit);
}

/**
 * Computes the Recently Watched list:
 * - Includes movies and individual episodes watched for >= 30 seconds.
 * - Includes completed movies and completed episodes (>= 95%).
 * - Newest activity first, deduplicated by `itemKey`.
 * - Separate from Continue Watching (removing from Continue Watching does NOT remove from Recently Watched unless explicitly removed from history).
 */
export function computeRecentlyWatched(
  items: readonly WatchHistoryItem[],
  options?: { catalog?: WatchCatalogKind | "all"; limit?: number },
): RecentlyWatchedEntry[] {
  const catalogFilter = options?.catalog ?? "all";
  const limit = options?.limit ?? 24;

  const seenKeys = new Set<string>();
  const out: RecentlyWatchedEntry[] = [];

  const sorted = [...items].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  for (const item of sorted) {
    if (catalogFilter !== "all" && item.catalog !== catalogFilter) continue;
    if (item.removedFromHistory) continue;
    if (!isEligibleForHistory(item.positionSeconds, item.durationSeconds)) continue;
    if (seenKeys.has(item.itemKey)) continue;
    seenKeys.add(item.itemKey);

    out.push({
      ...item,
      progressPercent: computeProgressPercent(item.positionSeconds, item.durationSeconds),
      completed: isCompletedProgress(item.positionSeconds, item.durationSeconds),
    });

    if (out.length >= limit) break;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Browser localStorage + offline dirty queue store
// ---------------------------------------------------------------------------

function emitHistoryChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(WATCH_HISTORY_CHANGE_EVENT));
  } catch {
    // Ignore dispatch errors
  }
}

export function subscribeWatchHistory(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (e: StorageEvent) => {
    if (
      e.key === null ||
      e.key === LEGACY_LOCAL_HISTORY_STORAGE_KEY ||
      e.key === GUEST_HISTORY_STORAGE_KEY ||
      e.key.startsWith(USER_HISTORY_STORAGE_PREFIX)
    ) {
      listener();
    }
  };
  window.addEventListener(WATCH_HISTORY_CHANGE_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(WATCH_HISTORY_CHANGE_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

function readWatchHistoryFromKey(storageKey: string): WatchHistoryItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: WatchHistoryItem[] = [];
    for (const entry of parsed) {
      if (entry && typeof entry === "object") {
        const normalized = normalizeWatchHistoryItem(entry as WatchHistoryItem);
        if (normalized) out.push(normalized);
      }
    }
    return out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  } catch {
    return [];
  }
}

export function readLocalWatchHistory(userIdOverride?: string | null): WatchHistoryItem[] {
  const uid = userIdOverride !== undefined ? userIdOverride : activeStorageUserId;
  return readWatchHistoryFromKey(getWatchHistoryStorageKey(uid));
}

export function readGuestWatchHistory(): WatchHistoryItem[] {
  return readWatchHistoryFromKey(GUEST_HISTORY_STORAGE_KEY);
}

export function clearGuestWatchHistory(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(GUEST_HISTORY_STORAGE_KEY);
    window.localStorage.removeItem(GUEST_DIRTY_KEYS_STORAGE_KEY);
  } catch {
    // Ignore storage failure
  }
  emitHistoryChanged();
}

export function clearUserLocalWatchHistory(userId?: string | null): void {
  const uid = sanitizeUserIdSegment(userId !== undefined ? userId : activeStorageUserId);
  if (typeof window !== "undefined") {
    try {
      if (uid) {
        window.localStorage.removeItem(getWatchHistoryStorageKey(uid));
        window.localStorage.removeItem(getDirtyKeysStorageKey(uid));
      }
      // Also clear legacy unscoped keys so prior account data can never leak
      window.localStorage.removeItem(LEGACY_LOCAL_HISTORY_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_LOCAL_DIRTY_KEYS_STORAGE_KEY);
    } catch {
      // Ignore storage failure
    }
  }
  if (!userId || activeStorageUserId === uid) {
    activeStorageUserId = null;
  }
  emitHistoryChanged();
}

export function writeLocalWatchHistory(
  items: readonly WatchHistoryItem[],
  userIdOverride?: string | null,
): WatchHistoryItem[] {
  const merged = mergeWatchHistoryItems([], items);
  const uid = userIdOverride !== undefined ? userIdOverride : activeStorageUserId;
  const storageKey = getWatchHistoryStorageKey(uid);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(merged));
    } catch {
      // Quota exceeded — trim aggressively and retry
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(merged.slice(0, 80)));
      } catch {
        // Ignore storage failure
      }
    }
    emitHistoryChanged();
  }
  return merged;
}

export function readDirtyWatchHistoryKeys(userIdOverride?: string | null): string[] {
  if (typeof window === "undefined") return [];
  const uid = userIdOverride !== undefined ? userIdOverride : activeStorageUserId;
  try {
    const raw = window.localStorage.getItem(getDirtyKeysStorageKey(uid));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string" && v.length > 0)
      : [];
  } catch {
    return [];
  }
}

export function markWatchHistoryKeysDirty(
  keys: readonly string[],
  userIdOverride?: string | null,
): void {
  if (typeof window === "undefined" || keys.length === 0) return;
  const uid = userIdOverride !== undefined ? userIdOverride : activeStorageUserId;
  try {
    const next = Array.from(new Set([...readDirtyWatchHistoryKeys(uid), ...keys])).slice(-200);
    window.localStorage.setItem(getDirtyKeysStorageKey(uid), JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
}

export function clearDirtyWatchHistoryKeys(
  keys?: readonly string[],
  userIdOverride?: string | null,
): void {
  if (typeof window === "undefined") return;
  const uid = userIdOverride !== undefined ? userIdOverride : activeStorageUserId;
  const dirtyKey = getDirtyKeysStorageKey(uid);
  try {
    if (!keys) {
      window.localStorage.removeItem(dirtyKey);
      return;
    }
    const drop = new Set(keys);
    const remaining = readDirtyWatchHistoryKeys(uid).filter((k) => !drop.has(k));
    if (remaining.length === 0) {
      window.localStorage.removeItem(dirtyKey);
    } else {
      window.localStorage.setItem(dirtyKey, JSON.stringify(remaining));
    }
  } catch {
    // Ignore storage errors
  }
}

export function getDirtyWatchHistoryItems(userIdOverride?: string | null): WatchHistoryItem[] {
  const uid = userIdOverride !== undefined ? userIdOverride : activeStorageUserId;
  const dirtyKeys = new Set(readDirtyWatchHistoryKeys(uid));
  if (dirtyKeys.size === 0) return [];
  return readLocalWatchHistory(uid).filter((item) => dirtyKeys.has(item.itemKey));
}

export function recordLocalWatchProgress(
  input: Omit<WatchHistoryItem, "updatedAtMs"> & { updatedAtMs?: number },
): WatchHistoryItem | null {
  const normalized = normalizeWatchHistoryItem({
    ...input,
    updatedAtMs: input.updatedAtMs ?? Date.now(),
    // Active playback automatically restores visibility in Continue Watching & Recently Watched
    removedFromContinue: false,
    removedFromHistory: false,
  });
  if (!normalized) return null;
  const current = readLocalWatchHistory();
  const merged = mergeWatchHistoryItems(current, [normalized]);
  writeLocalWatchHistory(merged);
  markWatchHistoryKeysDirty([normalized.itemKey]);
  return merged.find((i) => i.itemKey === normalized.itemKey) ?? normalized;
}

export function removeLocalWatchHistoryItem(
  itemKey: string,
  scope: "continue" | "history",
): WatchHistoryItem | null {
  const now = Date.now();
  const current = readLocalWatchHistory();
  const existing = current.find((i) => i.itemKey === itemKey);
  if (!existing) return null;

  const updated: WatchHistoryItem = {
    ...existing,
    updatedAtMs: Math.max(now, existing.updatedAtMs + 1),
    removedFromContinue: true,
    removedFromHistory: scope === "history" ? true : Boolean(existing.removedFromHistory),
  };

  const merged = mergeWatchHistoryItems(current, [updated]);
  writeLocalWatchHistory(merged);
  markWatchHistoryKeysDirty([updated.itemKey]);
  return updated;
}

export function resetLocalMovieProgress(itemKey: string): WatchHistoryItem | null {
  const now = Date.now();
  const current = readLocalWatchHistory();
  const existing = current.find((i) => i.itemKey === itemKey);
  if (!existing) return null;

  const updated: WatchHistoryItem = {
    ...existing,
    positionSeconds: 0,
    updatedAtMs: Math.max(now, existing.updatedAtMs + 1),
    removedFromContinue: false,
    removedFromHistory: false,
  };
  const merged = mergeWatchHistoryItems(current, [updated]);
  writeLocalWatchHistory(merged);
  markWatchHistoryKeysDirty([updated.itemKey]);
  return updated;
}

export function getBestLocalResumeSeconds(itemKey: string): number | null {
  const existing = readLocalWatchHistory().find((i) => i.itemKey === itemKey);
  if (!existing || existing.removedFromHistory) return null;
  if (existing.positionSeconds < 5) return null;
  if (isCompletedProgress(existing.positionSeconds, existing.durationSeconds)) return 0;
  return existing.positionSeconds;
}

export function hasMergedGuestHistoryForUser(userId: string): boolean {
  if (typeof window === "undefined" || !userId) return false;
  try {
    return window.localStorage.getItem(`${LOCAL_GUEST_MERGED_PREFIX}${userId}`) === "1";
  } catch {
    return false;
  }
}

export function markGuestHistoryMergedForUser(userId: string): void {
  if (typeof window === "undefined" || !userId) return;
  try {
    window.localStorage.setItem(`${LOCAL_GUEST_MERGED_PREFIX}${userId}`, "1");
  } catch {
    // Ignore storage errors
  }
}

export function buildStartFromBeginningUrl(watchUrl: string): string {
  const safe = sanitizeInternalPath(watchUrl, "/");
  const [basePath = "/", rawQuery = ""] = safe.split("?");
  const params = new URLSearchParams(rawQuery);
  params.set("start", "0");
  const qs = params.toString();
  return `${basePath}${qs ? `?${qs}` : ""}`;
}
