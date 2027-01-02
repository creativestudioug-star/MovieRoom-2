// Shared watch-history domain logic, types, and resilient browser localStorage + offline sync store.
// Pure functions here are framework-agnostic and unit-tested.

export const MIN_WATCH_HISTORY_SECONDS = 60;
export const COMPLETION_THRESHOLD_RATIO = 0.95;
export const RESUME_REWIND_SECONDS = 5;
export const MAX_LOCAL_HISTORY_ITEMS = 250;
export const DEFAULT_CONTINUE_WATCHING_LIMIT = 20;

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

export type SeriesEpisodeRef = {
  episodeId?: string | null;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  watchUrl: string;
  thumbnailUrl?: string | null;
};

export type WatchHistoryItem = {
  /** Stable unique identifier per movie or individual episode (e.g. "movie:slug", "episode:uuid", "axis_movie:path", "axis_ep:path:s1e2"). */
  itemKey: string;
  mediaType: WatchMediaType;
  catalog: WatchCatalogKind;
  contentId?: string | null;
  episodeId?: string | null;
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
  /** Next episode metadata (same season or S(n+1)E1) so Continue Watching automatically offers it at >= 95% or credits. */
  nextEpisode?: NextEpisodeMeta | null;
  positionSeconds: number;
  durationSeconds: number;
  /** Accumulated active playback time in seconds (excludes paused time). */
  watchedSeconds?: number | undefined;
  /** Optional timestamp (seconds) when end credits begin; reaching it marks the title finished even below 95%. */
  creditsStartSeconds?: number | null | undefined;
  /** Explicit finished flag (set when >= 95%, credits reached, ended, or user marks as watched). */
  finished?: boolean | undefined;
  /** ISO timestamp when the title or episode was marked finished. */
  finishedAt?: string | null | undefined;
  /** ISO timestamp of the most recent playback activity. */
  lastWatchedAt?: string | null | undefined;
  /** Epoch ms from client/server clock; strictly monotonic so older progress never overwrites newer progress. */
  updatedAtMs: number;
  /** True when user explicitly hid this item from Continue Watching (without marking it watched). */
  removedFromContinue?: boolean;
  /** Alias for removedFromContinue for database/API parity. */
  hiddenFromRow?: boolean;
  /** True when user explicitly removed this item from Recently Watched / all history. */
  removedFromHistory?: boolean;
};

export type ContinueWatchingEntry = WatchHistoryItem & {
  progressPercent: number;
  remainingSeconds: number;
  remainingLabel: string;
  resumePositionSeconds: number;
  /** True when the previous episode finished (or new episodes arrived) and this card offers an unwatched episode at 0:00. */
  isNextEpisodeOffer: boolean;
  /** True when a previously finished series returned because new episodes were added. */
  isNewEpisodeReturn?: boolean;
  /** The underlying itemKey to target when the user clicks "Remove from row" or "Mark as watched". */
  sourceItemKey: string;
  /** Screen-reader accessible label, e.g. "Resume Title, season 2 episode 5, 23 minutes left". */
  ariaLabel: string;
};

export type RecentlyWatchedEntry = WatchHistoryItem & {
  progressPercent: number;
  completed: boolean;
};

export type TitleProgressState = {
  status: "none" | "in_progress" | "watched";
  progressPercent: number;
  positionSeconds: number;
  durationSeconds: number;
  remainingSeconds: number;
  remainingLabel: string | null;
  resumePositionSeconds: number;
  seasonNumber: number | null;
  episodeNumber: number | null;
  episodeTitle: string | null;
  episodeId: string | null;
  watchUrl: string | null;
  actionLabel: string;
  isNextEpisodeOffer: boolean;
  finishedAt: string | null;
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

export function isCompletedProgress(
  positionSeconds: number,
  durationSeconds: number,
  opts?: { finished?: boolean | undefined; creditsStartSeconds?: number | null | undefined },
): boolean {
  if (opts?.finished) return true;
  if (
    typeof opts?.creditsStartSeconds === "number" &&
    Number.isFinite(opts.creditsStartSeconds) &&
    opts.creditsStartSeconds > 0 &&
    Number.isFinite(positionSeconds) &&
    positionSeconds >= opts.creditsStartSeconds
  ) {
    return true;
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return false;
  return computeProgressRatio(positionSeconds, durationSeconds) >= COMPLETION_THRESHOLD_RATIO;
}

/**
 * Returns true when an item qualifies to be recorded in Watch History / Continue Watching.
 * Requires at least 60 seconds watched (using active `watchedSeconds` when tracked so paused time
 * and seeking straight past 60s do not count). Explicit `finished: true` (e.g. user clicked
 * "Mark as watched") always qualifies.
 */
export function isEligibleForHistory(
  positionSeconds: number,
  durationSeconds: number,
  opts?: { watchedSeconds?: number | undefined; finished?: boolean | undefined },
): boolean {
  if (opts?.finished) return true;
  if (typeof opts?.watchedSeconds === "number" && Number.isFinite(opts.watchedSeconds)) {
    return opts.watchedSeconds >= MIN_WATCH_HISTORY_SECONDS;
  }
  if (!Number.isFinite(positionSeconds) || positionSeconds < MIN_WATCH_HISTORY_SECONDS) {
    return false;
  }
  void durationSeconds;
  return true;
}

/**
 * Computes the resume start timestamp:
 * - Returns 0 when finished (`>= 95%`, `finished === true`, credits reached, or <= 30s left).
 * - Otherwise rewinds ~5 seconds so viewers catch context seamlessly.
 */
export function computeResumePositionSeconds(
  positionSeconds: number,
  durationSeconds: number,
  opts?: { finished?: boolean | undefined; creditsStartSeconds?: number | null | undefined },
): number {
  if (!Number.isFinite(positionSeconds) || positionSeconds <= 0) return 0;
  if (isCompletedProgress(positionSeconds, durationSeconds, opts)) return 0;
  if (durationSeconds > 0 && positionSeconds > durationSeconds - 30) return 0;
  const rewound = Math.max(0, Math.floor(positionSeconds) - RESUME_REWIND_SECONDS);
  return rewound;
}

export function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

export function formatRemainingTime(remainingSeconds: number): string {
  const sec = Math.max(0, Math.floor(remainingSeconds));
  if (sec < 60) return "< 1 min left";
  const totalMinutes = Math.ceil(sec / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours} hr ${minutes} min left` : `${hours} hr left`;
  }
  return `${totalMinutes} min left`;
}

export function formatRemainingTimeSpoken(remainingSeconds: number): string {
  const sec = Math.max(0, Math.floor(remainingSeconds));
  if (sec < 60) return "less than 1 minute left";
  const totalMinutes = Math.ceil(sec / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    const hWord = hours === 1 ? "hour" : "hours";
    const mWord = minutes === 1 ? "minute" : "minutes";
    return minutes > 0 ? `${hours} ${hWord} ${minutes} ${mWord} left` : `${hours} ${hWord} left`;
  }
  return `${totalMinutes} ${totalMinutes === 1 ? "minute" : "minutes"} left`;
}

export function formatEpisodeCode(
  seasonNumber?: number | null,
  episodeNumber?: number | null,
): string | null {
  if (typeof seasonNumber === "number" && seasonNumber >= 1 && typeof episodeNumber === "number" && episodeNumber >= 1) {
    return `S${seasonNumber} E${episodeNumber}`;
  }
  if (typeof episodeNumber === "number" && episodeNumber >= 1) {
    return `E${episodeNumber}`;
  }
  return null;
}

export function buildContinueAriaLabel(entry: {
  title: string;
  seriesTitle?: string | null;
  mediaType: WatchMediaType;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  remainingSeconds: number;
  isNextEpisodeOffer: boolean;
}): string {
  const name = entry.mediaType === "episode" ? entry.seriesTitle || entry.title : entry.title;
  const epSpoken =
    entry.mediaType === "episode" && entry.seasonNumber && entry.episodeNumber
      ? `, season ${entry.seasonNumber} episode ${entry.episodeNumber}`
      : "";
  if (entry.isNextEpisodeOffer) {
    return `Play next episode of ${name}${epSpoken}`;
  }
  const timeSpoken =
    entry.remainingSeconds > 0 ? `, ${formatRemainingTimeSpoken(entry.remainingSeconds)}` : "";
  return `Resume ${name}${epSpoken}${timeSpoken}`;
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

  const watchedSeconds =
    typeof raw.watchedSeconds === "number" && Number.isFinite(raw.watchedSeconds) && raw.watchedSeconds >= 0
      ? clampNonNegativeSeconds(raw.watchedSeconds)
      : undefined;
  const creditsStartSeconds =
    typeof raw.creditsStartSeconds === "number" && Number.isFinite(raw.creditsStartSeconds) && raw.creditsStartSeconds > 0
      ? clampNonNegativeSeconds(raw.creditsStartSeconds)
      : null;
  const finished = isCompletedProgress(positionSeconds, durationSeconds, {
    finished: Boolean(raw.finished),
    creditsStartSeconds,
  });
  const finishedAt = finished
    ? (typeof raw.finishedAt === "string" && raw.finishedAt.trim()
        ? raw.finishedAt.trim().slice(0, 64)
        : new Date(updatedAtMs).toISOString())
    : null;
  const lastWatchedAt =
    typeof raw.lastWatchedAt === "string" && raw.lastWatchedAt.trim()
      ? raw.lastWatchedAt.trim().slice(0, 64)
      : new Date(updatedAtMs).toISOString();
  const hidden = Boolean(raw.removedFromContinue || raw.hiddenFromRow);

  return {
    itemKey,
    mediaType,
    catalog,
    contentId: raw.contentId ? String(raw.contentId).trim().slice(0, 120) : null,
    episodeId: raw.episodeId
      ? String(raw.episodeId).trim().slice(0, 120)
      : mediaType === "episode" && raw.contentId
        ? String(raw.contentId).trim().slice(0, 120)
        : null,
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
    ...(watchedSeconds !== undefined ? { watchedSeconds } : {}),
    ...(creditsStartSeconds !== null ? { creditsStartSeconds } : {}),
    finished,
    finishedAt,
    lastWatchedAt,
    updatedAtMs,
    removedFromContinue: hidden,
    hiddenFromRow: hidden,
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
      const mergedWatched = Math.max(existing.watchedSeconds ?? 0, normalized.watchedSeconds ?? 0);
      // Preserve richer metadata (poster/nextEpisode/seriesTitle) if the newer partial ping lacked it
      byKey.set(normalized.itemKey, {
        ...normalized,
        posterUrl: normalized.posterUrl ?? existing.posterUrl ?? null,
        thumbnailUrl: normalized.thumbnailUrl ?? existing.thumbnailUrl ?? null,
        nextEpisode: normalized.nextEpisode !== undefined ? normalized.nextEpisode : (existing.nextEpisode ?? null),
        seriesTitle: normalized.seriesTitle ?? existing.seriesTitle ?? null,
        seriesSlug: normalized.seriesSlug ?? existing.seriesSlug ?? null,
        seriesKey: normalized.seriesKey ?? existing.seriesKey ?? null,
        episodeTitle: normalized.episodeTitle ?? existing.episodeTitle ?? null,
        episodeId: normalized.episodeId ?? existing.episodeId ?? null,
        ...(mergedWatched > 0 ? { watchedSeconds: mergedWatched } : {}),
      });
      return;
    }
    if (normalized.updatedAtMs === existing.updatedAtMs) {
      const pickIncoming =
        normalized.positionSeconds > existing.positionSeconds ||
        Boolean(normalized.finished && !existing.finished) ||
        Boolean(normalized.removedFromHistory && !existing.removedFromHistory) ||
        Boolean(normalized.removedFromContinue && !existing.removedFromContinue);
      if (pickIncoming) {
        byKey.set(normalized.itemKey, {
          ...existing,
          ...normalized,
          posterUrl: normalized.posterUrl ?? existing.posterUrl ?? null,
          thumbnailUrl: normalized.thumbnailUrl ?? existing.thumbnailUrl ?? null,
          episodeId: normalized.episodeId ?? existing.episodeId ?? null,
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
 * Finds the first unwatched episode in a sorted episode catalog list (rule 9: when new episodes
 * are added to a previously finished series, it returns to Continue Watching at the first unwatched episode).
 */
export function findFirstUnwatchedEpisode(
  catalogEpisodes: readonly SeriesEpisodeRef[],
  watchedItemsForSeries: readonly WatchHistoryItem[],
): SeriesEpisodeRef | null {
  if (catalogEpisodes.length === 0) return null;
  const sorted = [...catalogEpisodes].sort(
    (a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber,
  );
  const completedKeys = new Set<string>();
  const completedIds = new Set<string>();
  for (const w of watchedItemsForSeries) {
    const done = isCompletedProgress(w.positionSeconds, w.durationSeconds, {
      finished: w.finished,
      creditsStartSeconds: w.creditsStartSeconds,
    });
    if (!done) continue;
    if (w.seasonNumber && w.episodeNumber) {
      completedKeys.add(`s${w.seasonNumber}e${w.episodeNumber}`);
    }
    if (w.episodeId) completedIds.add(w.episodeId);
    if (w.contentId) completedIds.add(w.contentId);
  }
  for (const ep of sorted) {
    if (ep.episodeId && completedIds.has(ep.episodeId)) continue;
    if (completedKeys.has(`s${ep.seasonNumber}e${ep.episodeNumber}`)) continue;
    return ep;
  }
  return null;
}

/**
 * Computes the Continue Watching list following all movie & TV series rules:
 * - Only items watched for >= 60 seconds active playback (or explicitly marked finished).
 * - Newest activity first.
 * - Movies: excluded once >= 95% completed, credits reached, `finished === true`, or hidden from row.
 * - TV series: strictly ONE card per series based on the latest activity episode:
 *   - If latest episode is not finished: resume that exact episode (~5s rewind).
 *   - If latest episode IS finished and a next episode exists (from `nextEpisode` OR `seriesCatalogMap`
 *     with newly added episodes): offer the next / first unwatched episode at 0:00 across seasons.
 *   - If latest episode IS finished and NO unwatched episode exists: omit series & treat as Watched.
 */
export function computeContinueWatching(
  items: readonly WatchHistoryItem[],
  options?: {
    catalog?: WatchCatalogKind | "all";
    mediaType?: WatchMediaType | "all";
    limit?: number;
    seriesCatalogMap?: ReadonlyMap<string, readonly SeriesEpisodeRef[]> | Record<string, readonly SeriesEpisodeRef[]>;
  },
): ContinueWatchingEntry[] {
  const catalogFilter = options?.catalog ?? "all";
  const mediaTypeFilter = options?.mediaType ?? "all";
  const limit = options?.limit ?? DEFAULT_CONTINUE_WATCHING_LIMIT;

  const getSeriesCatalog = (groupKey: string): readonly SeriesEpisodeRef[] | undefined => {
    const map = options?.seriesCatalogMap;
    if (!map) return undefined;
    if (map instanceof Map) return map.get(groupKey);
    return (map as Record<string, readonly SeriesEpisodeRef[]>)[groupKey];
  };

  const sorted = [...items]
    .filter((item) => catalogFilter === "all" || item.catalog === catalogFilter)
    .filter((item) => mediaTypeFilter === "all" || item.mediaType === mediaTypeFilter)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  const bySeries = new Map<string, WatchHistoryItem[]>();
  for (const item of sorted) {
    if (item.mediaType !== "episode" || item.removedFromHistory) continue;
    const gk = getEffectiveSeriesGroupKey(item);
    const list = bySeries.get(gk);
    if (list) list.push(item);
    else bySeries.set(gk, [item]);
  }

  const results: ContinueWatchingEntry[] = [];
  const seenSeries = new Set<string>();

  for (const item of sorted) {
    if (item.mediaType === "movie") {
      if (item.removedFromHistory || item.removedFromContinue || item.hiddenFromRow) continue;
      if (
        !isEligibleForHistory(item.positionSeconds, item.durationSeconds, {
          watchedSeconds: item.watchedSeconds,
          finished: item.finished,
        })
      ) {
        continue;
      }
      if (
        isCompletedProgress(item.positionSeconds, item.durationSeconds, {
          finished: item.finished,
          creditsStartSeconds: item.creditsStartSeconds,
        })
      ) {
        continue;
      }

      const progressPercent = computeProgressPercent(item.positionSeconds, item.durationSeconds);
      const remainingSeconds =
        item.durationSeconds > 0 ? Math.max(0, item.durationSeconds - item.positionSeconds) : 0;
      const resumePositionSeconds = computeResumePositionSeconds(
        item.positionSeconds,
        item.durationSeconds,
        { finished: item.finished, creditsStartSeconds: item.creditsStartSeconds },
      );

      results.push({
        ...item,
        progressPercent,
        remainingSeconds,
        remainingLabel: remainingSeconds > 0 ? formatRemainingTime(remainingSeconds) : "",
        resumePositionSeconds,
        isNextEpisodeOffer: false,
        sourceItemKey: item.itemKey,
        ariaLabel: buildContinueAriaLabel({
          title: item.title,
          mediaType: "movie",
          remainingSeconds,
          isNextEpisodeOffer: false,
        }),
      });
      continue;
    }

    // TV Series: strictly one card per series determined by the newest episode activity
    const groupKey = getEffectiveSeriesGroupKey(item);
    if (seenSeries.has(groupKey)) continue;

    if (
      !isEligibleForHistory(item.positionSeconds, item.durationSeconds, {
        watchedSeconds: item.watchedSeconds,
        finished: item.finished,
      })
    ) {
      continue;
    }

    seenSeries.add(groupKey);

    if (item.removedFromHistory || item.removedFromContinue || item.hiddenFromRow) {
      continue;
    }

    const completed = isCompletedProgress(item.positionSeconds, item.durationSeconds, {
      finished: item.finished,
      creditsStartSeconds: item.creditsStartSeconds,
    });
    if (!completed) {
      const progressPercent = computeProgressPercent(item.positionSeconds, item.durationSeconds);
      const remainingSeconds =
        item.durationSeconds > 0 ? Math.max(0, item.durationSeconds - item.positionSeconds) : 0;
      const resumePositionSeconds = computeResumePositionSeconds(
        item.positionSeconds,
        item.durationSeconds,
        { finished: item.finished, creditsStartSeconds: item.creditsStartSeconds },
      );
      results.push({
        ...item,
        progressPercent,
        remainingSeconds,
        remainingLabel: remainingSeconds > 0 ? formatRemainingTime(remainingSeconds) : "",
        resumePositionSeconds,
        isNextEpisodeOffer: false,
        sourceItemKey: item.itemKey,
        ariaLabel: buildContinueAriaLabel({
          title: item.title,
          seriesTitle: item.seriesTitle ?? null,
          mediaType: "episode",
          seasonNumber: item.seasonNumber ?? null,
          episodeNumber: item.episodeNumber ?? null,
          remainingSeconds,
          isNextEpisodeOffer: false,
        }),
      });
      continue;
    }

    // Episode finished: prefer explicit nextEpisode if unwatched, or fall back to full series catalog
    // so newly added episodes automatically revive a previously finished series (rule 9).
    const seriesWatched = bySeries.get(groupKey) ?? [item];
    const catalogEps = getSeriesCatalog(groupKey);
    const firstUnwatched = catalogEps ? findFirstUnwatchedEpisode(catalogEps, seriesWatched) : null;

    const offer: NextEpisodeMeta | null = firstUnwatched
      ? {
          watchUrl: firstUnwatched.watchUrl,
          title: firstUnwatched.title,
          seasonNumber: firstUnwatched.seasonNumber,
          episodeNumber: firstUnwatched.episodeNumber,
          episodeId: firstUnwatched.episodeId ?? null,
          thumbnailUrl: firstUnwatched.thumbnailUrl ?? null,
        }
      : item.nextEpisode ?? null;

    if (offer) {
      const isNewEpisodeReturn = Boolean(!item.nextEpisode && firstUnwatched);
      results.push({
        ...item,
        itemKey: offer.episodeId
          ? buildEpisodeItemKey(offer.episodeId)
          : item.detailPath
            ? buildAxisEpisodeItemKey(item.detailPath, offer.seasonNumber, offer.episodeNumber)
            : `${item.itemKey}:next`,
        episodeId: offer.episodeId ?? null,
        watchUrl: offer.watchUrl,
        seasonNumber: offer.seasonNumber,
        episodeNumber: offer.episodeNumber,
        episodeTitle: offer.title,
        thumbnailUrl: offer.thumbnailUrl || item.thumbnailUrl || item.posterUrl || null,
        positionSeconds: 0,
        durationSeconds: 0,
        progressPercent: 0,
        remainingSeconds: 0,
        remainingLabel: isNewEpisodeReturn ? "New episode" : "Up next",
        resumePositionSeconds: 0,
        finished: false,
        finishedAt: null,
        isNextEpisodeOffer: true,
        isNewEpisodeReturn,
        sourceItemKey: item.itemKey,
        ariaLabel: buildContinueAriaLabel({
          title: item.title,
          seriesTitle: item.seriesTitle ?? null,
          mediaType: "episode",
          seasonNumber: offer.seasonNumber,
          episodeNumber: offer.episodeNumber,
          remainingSeconds: 0,
          isNextEpisodeOffer: true,
        }),
      });
    }
  }

  return results.slice(0, limit);
}

/**
 * Computes the Recently Watched list:
 * - Includes movies and individual episodes watched for >= 60 seconds (or marked finished).
 * - Includes completed movies and completed episodes (>= 95%, credits reached, or finished).
 * - Newest activity first, deduplicated by `itemKey`.
 * - Separate from Continue Watching (hiding from Continue Watching does NOT remove from Watch History).
 */
export function computeRecentlyWatched(
  items: readonly WatchHistoryItem[],
  options?: { catalog?: WatchCatalogKind | "all"; limit?: number },
): RecentlyWatchedEntry[] {
  const catalogFilter = options?.catalog ?? "all";
  const limit = options?.limit ?? 50;

  const seenKeys = new Set<string>();
  const out: RecentlyWatchedEntry[] = [];

  const sorted = [...items].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  for (const item of sorted) {
    if (catalogFilter !== "all" && item.catalog !== catalogFilter) continue;
    if (item.removedFromHistory) continue;
    if (
      !isEligibleForHistory(item.positionSeconds, item.durationSeconds, {
        watchedSeconds: item.watchedSeconds,
        finished: item.finished,
      })
    ) {
      continue;
    }
    if (seenKeys.has(item.itemKey)) continue;
    seenKeys.add(item.itemKey);

    out.push({
      ...item,
      progressPercent: computeProgressPercent(item.positionSeconds, item.durationSeconds),
      completed: isCompletedProgress(item.positionSeconds, item.durationSeconds, {
        finished: item.finished,
        creditsStartSeconds: item.creditsStartSeconds,
      }),
    });

    if (out.length >= limit) break;
  }

  return out;
}

const EMPTY_PROGRESS_STATE: TitleProgressState = {
  status: "none",
  progressPercent: 0,
  positionSeconds: 0,
  durationSeconds: 0,
  remainingSeconds: 0,
  remainingLabel: null,
  resumePositionSeconds: 0,
  seasonNumber: null,
  episodeNumber: null,
  episodeTitle: null,
  episodeId: null,
  watchUrl: null,
  actionLabel: "Watch Now",
  isNextEpisodeOffer: false,
  finishedAt: null,
};

/**
 * Resolves watched / in-progress status for a movie, series, or episode from history items.
 * For series, if any episode is unfinished or has a next episode (including newly added episodes),
 * status is `in_progress` with `"Resume S2 E5"`. If all episodes are finished, status is `watched`
 * with `"Watch again"`.
 */
export function resolveTitleProgressState(
  items: readonly WatchHistoryItem[],
  lookup: {
    itemKey?: string | null;
    contentId?: string | null;
    slug?: string | null;
    detailPath?: string | null;
    seriesSlug?: string | null;
    seriesKey?: string | null;
    mediaType?: "movie" | "series" | "episode";
    catalogEpisodes?: readonly SeriesEpisodeRef[];
  },
): TitleProgressState {
  const matches = items.filter((item) => {
    if (item.removedFromHistory) return false;
    if (lookup.itemKey && item.itemKey === lookup.itemKey) return true;
    if (lookup.mediaType === "series") {
      if (lookup.seriesKey && item.seriesKey === lookup.seriesKey) return true;
      if (lookup.seriesSlug && item.seriesSlug === lookup.seriesSlug) return true;
      if (lookup.detailPath && item.detailPath === lookup.detailPath && item.mediaType === "episode") return true;
      return false;
    }
    if (lookup.contentId && (item.contentId === lookup.contentId || item.episodeId === lookup.contentId)) return true;
    if (lookup.slug && item.slug === lookup.slug) return true;
    if (lookup.detailPath && item.detailPath === lookup.detailPath && item.mediaType === "movie") return true;
    return false;
  });

  if (matches.length === 0) return EMPTY_PROGRESS_STATE;

  const eligible = matches.filter((m) =>
    isEligibleForHistory(m.positionSeconds, m.durationSeconds, {
      watchedSeconds: m.watchedSeconds,
      finished: m.finished,
    }),
  );
  if (eligible.length === 0) return EMPTY_PROGRESS_STATE;

  const sorted = [...eligible].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const latest = sorted[0]!;

  if (lookup.mediaType === "series" || (latest.mediaType === "episode" && !lookup.itemKey && !lookup.contentId)) {
    const done = isCompletedProgress(latest.positionSeconds, latest.durationSeconds, {
      finished: latest.finished,
      creditsStartSeconds: latest.creditsStartSeconds,
    });
    if (!done) {
      const pct = computeProgressPercent(latest.positionSeconds, latest.durationSeconds);
      const rem = latest.durationSeconds > 0 ? Math.max(0, latest.durationSeconds - latest.positionSeconds) : 0;
      const code = formatEpisodeCode(latest.seasonNumber, latest.episodeNumber);
      return {
        status: "in_progress",
        progressPercent: pct,
        positionSeconds: latest.positionSeconds,
        durationSeconds: latest.durationSeconds,
        remainingSeconds: rem,
        remainingLabel: rem > 0 ? formatRemainingTime(rem) : null,
        resumePositionSeconds: computeResumePositionSeconds(latest.positionSeconds, latest.durationSeconds, {
          finished: latest.finished,
          creditsStartSeconds: latest.creditsStartSeconds,
        }),
        seasonNumber: latest.seasonNumber ?? null,
        episodeNumber: latest.episodeNumber ?? null,
        episodeTitle: latest.episodeTitle ?? null,
        episodeId: latest.episodeId ?? latest.contentId ?? null,
        watchUrl: latest.watchUrl,
        actionLabel: code ? `Resume ${code}` : "Resume",
        isNextEpisodeOffer: false,
        finishedAt: null,
      };
    }

    const firstUnwatched = lookup.catalogEpisodes
      ? findFirstUnwatchedEpisode(lookup.catalogEpisodes, sorted)
      : null;
    const nextOffer: NextEpisodeMeta | null = firstUnwatched
      ? {
          watchUrl: firstUnwatched.watchUrl,
          title: firstUnwatched.title,
          seasonNumber: firstUnwatched.seasonNumber,
          episodeNumber: firstUnwatched.episodeNumber,
          episodeId: firstUnwatched.episodeId ?? null,
          thumbnailUrl: firstUnwatched.thumbnailUrl ?? null,
        }
      : latest.nextEpisode ?? null;

    if (nextOffer) {
      const code = formatEpisodeCode(nextOffer.seasonNumber, nextOffer.episodeNumber);
      return {
        status: "in_progress",
        progressPercent: 0,
        positionSeconds: 0,
        durationSeconds: 0,
        remainingSeconds: 0,
        remainingLabel: firstUnwatched && !latest.nextEpisode ? "New episode" : "Up next",
        resumePositionSeconds: 0,
        seasonNumber: nextOffer.seasonNumber,
        episodeNumber: nextOffer.episodeNumber,
        episodeTitle: nextOffer.title,
        episodeId: nextOffer.episodeId ?? null,
        watchUrl: nextOffer.watchUrl,
        actionLabel: code ? `Play ${code}` : "Next episode",
        isNextEpisodeOffer: true,
        finishedAt: null,
      };
    }

    return {
      status: "watched",
      progressPercent: 100,
      positionSeconds: 0,
      durationSeconds: latest.durationSeconds,
      remainingSeconds: 0,
      remainingLabel: null,
      resumePositionSeconds: 0,
      seasonNumber: latest.seasonNumber ?? null,
      episodeNumber: latest.episodeNumber ?? null,
      episodeTitle: latest.episodeTitle ?? null,
      episodeId: latest.episodeId ?? latest.contentId ?? null,
      watchUrl: buildStartFromBeginningUrl(latest.watchUrl),
      actionLabel: "Watch again",
      isNextEpisodeOffer: false,
      finishedAt: latest.finishedAt ?? new Date(latest.updatedAtMs).toISOString(),
    };
  }

  const completed = isCompletedProgress(latest.positionSeconds, latest.durationSeconds, {
    finished: latest.finished,
    creditsStartSeconds: latest.creditsStartSeconds,
  });
  if (completed) {
    return {
      status: "watched",
      progressPercent: 100,
      positionSeconds: 0,
      durationSeconds: latest.durationSeconds,
      remainingSeconds: 0,
      remainingLabel: null,
      resumePositionSeconds: 0,
      seasonNumber: latest.seasonNumber ?? null,
      episodeNumber: latest.episodeNumber ?? null,
      episodeTitle: latest.episodeTitle ?? null,
      episodeId: latest.episodeId ?? null,
      watchUrl: buildStartFromBeginningUrl(latest.watchUrl),
      actionLabel: "Watch again",
      isNextEpisodeOffer: false,
      finishedAt: latest.finishedAt ?? new Date(latest.updatedAtMs).toISOString(),
    };
  }

  const progressPercent = computeProgressPercent(latest.positionSeconds, latest.durationSeconds);
  const remainingSeconds =
    latest.durationSeconds > 0 ? Math.max(0, latest.durationSeconds - latest.positionSeconds) : 0;
  return {
    status: "in_progress",
    progressPercent,
    positionSeconds: latest.positionSeconds,
    durationSeconds: latest.durationSeconds,
    remainingSeconds,
    remainingLabel: remainingSeconds > 0 ? formatRemainingTime(remainingSeconds) : null,
    resumePositionSeconds: computeResumePositionSeconds(latest.positionSeconds, latest.durationSeconds, {
      finished: latest.finished,
      creditsStartSeconds: latest.creditsStartSeconds,
    }),
    seasonNumber: latest.seasonNumber ?? null,
    episodeNumber: latest.episodeNumber ?? null,
    episodeTitle: latest.episodeTitle ?? null,
    episodeId: latest.episodeId ?? null,
    watchUrl: latest.watchUrl,
    actionLabel: "Resume",
    isNextEpisodeOffer: false,
    finishedAt: null,
  };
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
    hiddenFromRow: true,
    removedFromHistory: scope === "history" ? true : Boolean(existing.removedFromHistory),
  };

  const merged = mergeWatchHistoryItems(current, [updated]);
  writeLocalWatchHistory(merged);
  markWatchHistoryKeysDirty([updated.itemKey]);
  return updated;
}

export function unhideLocalWatchHistoryItem(itemKey: string): WatchHistoryItem | null {
  const now = Date.now();
  const current = readLocalWatchHistory();
  const existing = current.find((i) => i.itemKey === itemKey);
  if (!existing) return null;

  const updated: WatchHistoryItem = {
    ...existing,
    updatedAtMs: Math.max(now, existing.updatedAtMs + 1),
    removedFromContinue: false,
    hiddenFromRow: false,
    removedFromHistory: false,
  };

  const merged = mergeWatchHistoryItems(current, [updated]);
  writeLocalWatchHistory(merged);
  markWatchHistoryKeysDirty([updated.itemKey]);
  return updated;
}

export function markLocalWatchHistoryFinished(itemKey: string): WatchHistoryItem | null {
  const now = Date.now();
  const current = readLocalWatchHistory();
  const existing = current.find((i) => i.itemKey === itemKey);
  if (!existing) return null;
  const iso = new Date(Math.max(now, existing.updatedAtMs + 1)).toISOString();
  const updated: WatchHistoryItem = {
    ...existing,
    positionSeconds: existing.durationSeconds > 0 ? existing.durationSeconds : Math.max(existing.positionSeconds, MIN_WATCH_HISTORY_SECONDS),
    watchedSeconds: Math.max(existing.watchedSeconds ?? 0, MIN_WATCH_HISTORY_SECONDS),
    finished: true,
    finishedAt: iso,
    lastWatchedAt: iso,
    updatedAtMs: Math.max(now, existing.updatedAtMs + 1),
    removedFromContinue: false,
    hiddenFromRow: false,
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
    watchedSeconds: 0,
    finished: false,
    finishedAt: null,
    updatedAtMs: Math.max(now, existing.updatedAtMs + 1),
    removedFromContinue: false,
    hiddenFromRow: false,
    removedFromHistory: false,
  };
  const merged = mergeWatchHistoryItems(current, [updated]);
  writeLocalWatchHistory(merged);
  markWatchHistoryKeysDirty([updated.itemKey]);
  return updated;
}

export function clearAllLocalWatchHistoryItems(): void {
  writeLocalWatchHistory([]);
  clearDirtyWatchHistoryKeys();
}

export function getBestLocalResumeSeconds(itemKey: string): number | null {
  const existing = readLocalWatchHistory().find((i) => i.itemKey === itemKey);
  if (!existing || existing.removedFromHistory) return null;
  if (
    isCompletedProgress(existing.positionSeconds, existing.durationSeconds, {
      finished: existing.finished,
      creditsStartSeconds: existing.creditsStartSeconds,
    })
  ) {
    return 0;
  }
  if (existing.positionSeconds < 5) return null;
  return computeResumePositionSeconds(existing.positionSeconds, existing.durationSeconds, {
    finished: existing.finished,
    creditsStartSeconds: existing.creditsStartSeconds,
  });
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
