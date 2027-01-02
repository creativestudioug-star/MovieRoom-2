// Server-only cross-device watch-history persistence service.
// Stores full movie & episode playback history per authenticated user in PostgreSQL (`public.user_watch_history`)
// with monotonic `updated_at_ms` protection so older progress can never overwrite newer progress.
// Also mirrors valid Supabase UUID movie/episode rows to `public.watch_history` for Android/TV sync.

import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import {
  DEFAULT_CONTINUE_WATCHING_LIMIT,
  MIN_WATCH_HISTORY_SECONDS,
  computeContinueWatching,
  isCompletedProgress,
  mergeWatchHistoryItems,
  normalizeWatchHistoryItem,
  resolveTitleProgressState,
  type ContinueWatchingEntry,
  type SeriesEpisodeRef,
  type TitleProgressState,
  type WatchCatalogKind,
  type WatchHistoryItem,
  type WatchMediaType,
} from "./watch-history";
import { isVisiblePublicCatalogRecord } from "./catalog";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export const USER_WATCH_HISTORY_SETUP_SQL = `
CREATE TABLE IF NOT EXISTS public.user_watch_history (
  user_id uuid NOT NULL,
  item_key text NOT NULL,
  media_type text NOT NULL CHECK (media_type IN ('movie', 'episode')),
  catalog text NOT NULL DEFAULT 'translated' CHECK (catalog IN ('translated', 'non_translated')),
  content_id text NULL,
  episode_id text NULL,
  slug text NULL,
  detail_path text NULL,
  series_key text NULL,
  series_slug text NULL,
  series_title text NULL,
  title text NOT NULL,
  episode_title text NULL,
  poster_url text NULL,
  thumbnail_url text NULL,
  watch_url text NOT NULL,
  detail_url text NOT NULL,
  season_number integer NULL,
  episode_number integer NULL,
  next_episode jsonb NULL,
  position_seconds integer NOT NULL DEFAULT 0 CHECK (position_seconds >= 0),
  duration_seconds integer NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  watched_seconds integer NOT NULL DEFAULT 0 CHECK (watched_seconds >= 0),
  finished boolean NOT NULL DEFAULT false,
  finished_at timestamptz NULL,
  hidden_from_row boolean NOT NULL DEFAULT false,
  last_watched_at timestamptz NOT NULL DEFAULT now(),
  updated_at_ms bigint NOT NULL DEFAULT 0,
  removed_from_continue boolean NOT NULL DEFAULT false,
  removed_from_history boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_key)
);
ALTER TABLE public.user_watch_history
  ADD COLUMN IF NOT EXISTS episode_id text NULL,
  ADD COLUMN IF NOT EXISTS watched_seconds integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS finished boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS finished_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS hidden_from_row boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_watched_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS user_watch_history_user_updated_idx
  ON public.user_watch_history (user_id, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS user_watch_history_continue_idx
  ON public.user_watch_history (user_id, last_watched_at DESC, updated_at_ms DESC)
  WHERE hidden_from_row = false AND removed_from_history = false;
ALTER TABLE public.user_watch_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_watch_history FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_watch_history TO authenticated, service_role;
`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_FALLBACK_FILE = path.resolve(process.cwd(), ".local-data", "user-watch-history.json");

const globalWh = globalThis as unknown as {
  __msWhBootstrapPromise?: Promise<boolean> | null;
  __msWhSqlClient?: ReturnType<typeof postgres> | null;
  __msWhSqlClientUrl?: string | null;
  __msWhLocalFallback?: Map<string, WatchHistoryItem[]>;
};

function isLocalDbHost(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1";
  } catch {
    return false;
  }
}

function getSqlClient(): ReturnType<typeof postgres> | null {
  if (typeof process !== "undefined" && process.env["VITEST"]) return null;
  const url = getResolvedDatabaseUrl();
  if (!url) return null;
  if (globalWh.__msWhSqlClient && globalWh.__msWhSqlClientUrl === url) {
    return globalWh.__msWhSqlClient;
  }
  const client = postgres(url, {
    prepare: false,
    max: 4,
    connect_timeout: 6,
    idle_timeout: 20,
    ssl: isLocalDbHost(url) ? false : "require",
  });
  globalWh.__msWhSqlClient = client;
  globalWh.__msWhSqlClientUrl = url;
  return client;
}

async function ensureWatchHistoryTable(): Promise<boolean> {
  const client = getSqlClient();
  if (!client) return false;
  if (globalWh.__msWhBootstrapPromise) return globalWh.__msWhBootstrapPromise;
  globalWh.__msWhBootstrapPromise = (async () => {
    try {
      const res = await executeDatabaseSql(USER_WATCH_HISTORY_SETUP_SQL);
      return res.ok;
    } catch {
      return false;
    }
  })();
  const ok = await globalWh.__msWhBootstrapPromise;
  if (!ok) {
    globalWh.__msWhBootstrapPromise = null;
  }
  return ok;
}

// ---------------------------------------------------------------------------
// Local persistent fallback (used only when DATABASE_URL is absent, e.g. local dev store)
// ---------------------------------------------------------------------------

function loadLocalFallbackMap(): Map<string, WatchHistoryItem[]> {
  if (globalWh.__msWhLocalFallback) return globalWh.__msWhLocalFallback;
  const map = new Map<string, WatchHistoryItem[]>();
  try {
    if (fs.existsSync(LOCAL_FALLBACK_FILE)) {
      const raw = JSON.parse(fs.readFileSync(LOCAL_FALLBACK_FILE, "utf8")) as Record<
        string,
        WatchHistoryItem[]
      >;
      if (raw && typeof raw === "object") {
        for (const [uid, items] of Object.entries(raw)) {
          if (Array.isArray(items)) {
            map.set(uid, mergeWatchHistoryItems([], items));
          }
        }
      }
    }
  } catch {
    // Ignore corrupt local file
  }
  globalWh.__msWhLocalFallback = map;
  return map;
}

function saveLocalFallbackMap(map: Map<string, WatchHistoryItem[]>): void {
  try {
    const dir = path.dirname(LOCAL_FALLBACK_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const obj: Record<string, WatchHistoryItem[]> = {};
    for (const [uid, items] of map.entries()) obj[uid] = items;
    fs.writeFileSync(LOCAL_FALLBACK_FILE, JSON.stringify(obj), "utf8");
  } catch {
    // Best-effort only
  }
}

type DbHistoryRow = {
  item_key: string;
  media_type: string;
  catalog: string;
  content_id: string | null;
  episode_id?: string | null;
  slug: string | null;
  detail_path: string | null;
  series_key: string | null;
  series_slug: string | null;
  series_title: string | null;
  title: string;
  episode_title: string | null;
  poster_url: string | null;
  thumbnail_url: string | null;
  watch_url: string;
  detail_url: string;
  season_number: number | null;
  episode_number: number | null;
  next_episode: unknown;
  position_seconds: number;
  duration_seconds: number;
  watched_seconds?: number | null;
  finished?: boolean | null;
  finished_at?: string | Date | null;
  hidden_from_row?: boolean | null;
  last_watched_at?: string | Date | null;
  updated_at_ms: string | number;
  removed_from_continue: boolean;
  removed_from_history: boolean;
};

function toIsoStringOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const s = String(val).trim();
  return s || null;
}

function rowToItem(row: DbHistoryRow): WatchHistoryItem | null {
  let nextEp = row.next_episode;
  if (typeof nextEp === "string") {
    try {
      nextEp = JSON.parse(nextEp);
    } catch {
      nextEp = null;
    }
  }
  const hidden = Boolean(row.removed_from_continue || row.hidden_from_row);
  return normalizeWatchHistoryItem({
    itemKey: row.item_key,
    mediaType: row.media_type === "episode" ? "episode" : "movie",
    catalog: row.catalog === "non_translated" ? "non_translated" : "translated",
    contentId: row.content_id,
    episodeId: row.episode_id ?? null,
    slug: row.slug,
    detailPath: row.detail_path,
    seriesKey: row.series_key,
    seriesSlug: row.series_slug,
    seriesTitle: row.series_title,
    title: row.title,
    episodeTitle: row.episode_title,
    posterUrl: row.poster_url,
    thumbnailUrl: row.thumbnail_url,
    watchUrl: row.watch_url,
    detailUrl: row.detail_url,
    seasonNumber: row.season_number,
    episodeNumber: row.episode_number,
    nextEpisode: (nextEp as WatchHistoryItem["nextEpisode"]) ?? null,
    positionSeconds: Number(row.position_seconds) || 0,
    durationSeconds: Number(row.duration_seconds) || 0,
    ...(typeof row.watched_seconds === "number" ? { watchedSeconds: Number(row.watched_seconds) } : {}),
    finished: Boolean(row.finished),
    finishedAt: toIsoStringOrNull(row.finished_at),
    lastWatchedAt: toIsoStringOrNull(row.last_watched_at),
    updatedAtMs: Number(row.updated_at_ms) || 0,
    removedFromContinue: hidden,
    hiddenFromRow: hidden,
    removedFromHistory: Boolean(row.removed_from_history),
  });
}

async function mirrorToLegacyWatchHistory(userId: string, item: WatchHistoryItem): Promise<void> {
  if (item.removedFromHistory) return;
  const contentId = item.contentId?.trim();
  if (!contentId || !UUID_RE.test(contentId)) return;
  try {
    const col = item.mediaType === "episode" ? "episode_id" : "movie_id";
    const { data: existing } = await supabaseAdmin
      .from("watch_history")
      .select("id")
      .eq("user_id", userId)
      .eq(col, contentId)
      .maybeSingle();

    const row = {
      position_seconds: Math.max(0, Math.floor(item.positionSeconds)),
      duration_seconds: Math.max(0, Math.floor(item.durationSeconds)),
      updated_at: new Date(item.updatedAtMs).toISOString(),
    };
    if (existing?.id) {
      await supabaseAdmin
        .from("watch_history")
        .update(row)
        .eq("id", existing.id)
        .eq("user_id", userId);
    } else {
      await supabaseAdmin.from("watch_history").insert({
        user_id: userId,
        [col]: contentId,
        ...row,
      });
    }
  } catch {
    // Non-fatal: live MunoWatch/Axis titles may not have FK rows in `movies`/`episodes`
  }
}

export async function listUserWatchHistory(userId: string): Promise<WatchHistoryItem[]> {
  if (!userId) return [];

  const ready = await ensureWatchHistoryTable();
  const sql = ready ? getSqlClient() : null;
  if (sql && UUID_RE.test(userId)) {
    try {
      const rows = await sql<DbHistoryRow[]>`
        SELECT
          item_key, media_type, catalog, content_id, episode_id, slug, detail_path,
          series_key, series_slug, series_title, title, episode_title,
          poster_url, thumbnail_url, watch_url, detail_url,
          season_number, episode_number, next_episode,
          position_seconds, duration_seconds, watched_seconds,
          finished, finished_at, hidden_from_row, last_watched_at,
          updated_at_ms, removed_from_continue, removed_from_history
        FROM public.user_watch_history
        WHERE user_id = ${userId}::uuid
        ORDER BY updated_at_ms DESC
        LIMIT 250
      `;
      return rows.map(rowToItem).filter((x): x is WatchHistoryItem => x !== null);
    } catch {
      // Fall through to local fallback
    }
  }

  const fallback = loadLocalFallbackMap();
  return [...(fallback.get(userId) ?? [])];
}

export async function upsertUserWatchHistoryItems(
  userId: string,
  incoming: readonly WatchHistoryItem[],
): Promise<WatchHistoryItem[]> {
  if (!userId || incoming.length === 0) return listUserWatchHistory(userId);

  const normalized = mergeWatchHistoryItems([], incoming);
  if (normalized.length === 0) return listUserWatchHistory(userId);

  const ready = await ensureWatchHistoryTable();
  const sql = ready ? getSqlClient() : null;

  if (sql && UUID_RE.test(userId)) {
    try {
      for (const item of normalized) {
        const nextEpJson = item.nextEpisode ? JSON.stringify(item.nextEpisode) : null;
        const hidden = Boolean(item.removedFromContinue || item.hiddenFromRow);
        const done = isCompletedProgress(item.positionSeconds, item.durationSeconds, {
          finished: item.finished,
          creditsStartSeconds: item.creditsStartSeconds,
        });
        const watchedSec = Math.max(0, Math.floor(item.watchedSeconds ?? 0));
        const lastWatchedIso = item.lastWatchedAt ?? new Date(item.updatedAtMs).toISOString();
        const finishedIso = done ? (item.finishedAt ?? lastWatchedIso) : null;
        // Monotonic upsert: NEVER allow older updated_at_ms to overwrite newer progress
        await sql`
          INSERT INTO public.user_watch_history (
            user_id, item_key, media_type, catalog, content_id, episode_id, slug, detail_path,
            series_key, series_slug, series_title, title, episode_title,
            poster_url, thumbnail_url, watch_url, detail_url,
            season_number, episode_number, next_episode,
            position_seconds, duration_seconds, watched_seconds,
            finished, finished_at, hidden_from_row, last_watched_at,
            updated_at_ms, removed_from_continue, removed_from_history, updated_at
          ) VALUES (
            ${userId}::uuid,
            ${item.itemKey},
            ${item.mediaType},
            ${item.catalog},
            ${item.contentId ?? null},
            ${item.episodeId ?? null},
            ${item.slug ?? null},
            ${item.detailPath ?? null},
            ${item.seriesKey ?? null},
            ${item.seriesSlug ?? null},
            ${item.seriesTitle ?? null},
            ${item.title},
            ${item.episodeTitle ?? null},
            ${item.posterUrl ?? null},
            ${item.thumbnailUrl ?? null},
            ${item.watchUrl},
            ${item.detailUrl},
            ${item.seasonNumber ?? null},
            ${item.episodeNumber ?? null},
            ${nextEpJson}::jsonb,
            ${item.positionSeconds},
            ${item.durationSeconds},
            ${watchedSec},
            ${done},
            ${finishedIso}::timestamptz,
            ${hidden},
            ${lastWatchedIso}::timestamptz,
            ${item.updatedAtMs},
            ${hidden},
            ${Boolean(item.removedFromHistory)},
            now()
          )
          ON CONFLICT (user_id, item_key) DO UPDATE SET
            media_type = EXCLUDED.media_type,
            catalog = EXCLUDED.catalog,
            content_id = COALESCE(EXCLUDED.content_id, public.user_watch_history.content_id),
            episode_id = COALESCE(EXCLUDED.episode_id, public.user_watch_history.episode_id),
            slug = COALESCE(EXCLUDED.slug, public.user_watch_history.slug),
            detail_path = COALESCE(EXCLUDED.detail_path, public.user_watch_history.detail_path),
            series_key = COALESCE(EXCLUDED.series_key, public.user_watch_history.series_key),
            series_slug = COALESCE(EXCLUDED.series_slug, public.user_watch_history.series_slug),
            series_title = COALESCE(EXCLUDED.series_title, public.user_watch_history.series_title),
            title = EXCLUDED.title,
            episode_title = COALESCE(EXCLUDED.episode_title, public.user_watch_history.episode_title),
            poster_url = COALESCE(EXCLUDED.poster_url, public.user_watch_history.poster_url),
            thumbnail_url = COALESCE(EXCLUDED.thumbnail_url, public.user_watch_history.thumbnail_url),
            watch_url = EXCLUDED.watch_url,
            detail_url = EXCLUDED.detail_url,
            season_number = COALESCE(EXCLUDED.season_number, public.user_watch_history.season_number),
            episode_number = COALESCE(EXCLUDED.episode_number, public.user_watch_history.episode_number),
            next_episode = COALESCE(EXCLUDED.next_episode, public.user_watch_history.next_episode),
            position_seconds = EXCLUDED.position_seconds,
            duration_seconds = GREATEST(EXCLUDED.duration_seconds, public.user_watch_history.duration_seconds),
            watched_seconds = GREATEST(EXCLUDED.watched_seconds, public.user_watch_history.watched_seconds),
            finished = EXCLUDED.finished,
            finished_at = CASE WHEN EXCLUDED.finished THEN COALESCE(EXCLUDED.finished_at, public.user_watch_history.finished_at, now()) ELSE NULL END,
            hidden_from_row = EXCLUDED.hidden_from_row,
            last_watched_at = EXCLUDED.last_watched_at,
            updated_at_ms = EXCLUDED.updated_at_ms,
            removed_from_continue = EXCLUDED.removed_from_continue,
            removed_from_history = EXCLUDED.removed_from_history,
            updated_at = now()
          WHERE public.user_watch_history.updated_at_ms <= EXCLUDED.updated_at_ms
        `;
      }

      // Mirror most recent items to legacy watch_history in background for Android/TV sync
      void Promise.allSettled(
        normalized.slice(0, 10).map((item) => mirrorToLegacyWatchHistory(userId, item)),
      );

      return listUserWatchHistory(userId);
    } catch {
      // Fall through to local fallback
    }
  }

  const fallback = loadLocalFallbackMap();
  const existing = fallback.get(userId) ?? [];
  const merged = mergeWatchHistoryItems(existing, normalized);
  fallback.set(userId, merged);
  saveLocalFallbackMap(fallback);

  void Promise.allSettled(
    normalized.slice(0, 10).map((item) => mirrorToLegacyWatchHistory(userId, item)),
  );

  return merged;
}

export async function updateUserWatchHistoryRemoval(
  userId: string,
  itemKey: string,
  scope: "continue" | "history",
  updatedAtMs: number,
): Promise<WatchHistoryItem[]> {
  const ready = await ensureWatchHistoryTable();
  const sql = ready ? getSqlClient() : null;
  const safeTs = Math.max(Date.now(), Math.floor(updatedAtMs || Date.now()));

  if (sql && UUID_RE.test(userId)) {
    try {
      await sql`
        UPDATE public.user_watch_history
        SET
          removed_from_continue = true,
          hidden_from_row = true,
          removed_from_history = CASE WHEN ${scope === "history"} THEN true ELSE removed_from_history END,
          updated_at_ms = GREATEST(updated_at_ms + 1, ${safeTs}),
          updated_at = now()
        WHERE user_id = ${userId}::uuid
          AND item_key = ${itemKey}
      `;
      return listUserWatchHistory(userId);
    } catch {
      // Fall through
    }
  }

  const fallback = loadLocalFallbackMap();
  const existing = fallback.get(userId) ?? [];
  const next = existing.map((item) =>
    item.itemKey === itemKey
      ? {
          ...item,
          removedFromContinue: true,
          hiddenFromRow: true,
          removedFromHistory: scope === "history" ? true : Boolean(item.removedFromHistory),
          updatedAtMs: Math.max(safeTs, item.updatedAtMs + 1),
        }
      : item,
  );
  fallback.set(userId, next);
  saveLocalFallbackMap(fallback);
  return next;
}

export async function unhideUserWatchHistoryItem(
  userId: string,
  itemKey: string,
  updatedAtMs?: number,
): Promise<WatchHistoryItem[]> {
  const ready = await ensureWatchHistoryTable();
  const sql = ready ? getSqlClient() : null;
  const safeTs = Math.max(Date.now(), Math.floor(updatedAtMs || Date.now()));

  if (sql && UUID_RE.test(userId)) {
    try {
      await sql`
        UPDATE public.user_watch_history
        SET
          removed_from_continue = false,
          hidden_from_row = false,
          removed_from_history = false,
          updated_at_ms = GREATEST(updated_at_ms + 1, ${safeTs}),
          updated_at = now()
        WHERE user_id = ${userId}::uuid
          AND item_key = ${itemKey}
      `;
      return listUserWatchHistory(userId);
    } catch {
      // Fall through
    }
  }

  const fallback = loadLocalFallbackMap();
  const existing = fallback.get(userId) ?? [];
  const next = existing.map((item) =>
    item.itemKey === itemKey
      ? {
          ...item,
          removedFromContinue: false,
          hiddenFromRow: false,
          removedFromHistory: false,
          updatedAtMs: Math.max(safeTs, item.updatedAtMs + 1),
        }
      : item,
  );
  fallback.set(userId, next);
  saveLocalFallbackMap(fallback);
  return next;
}

export async function markUserWatchHistoryFinished(
  userId: string,
  itemKey: string,
  updatedAtMs?: number,
): Promise<WatchHistoryItem[]> {
  const ready = await ensureWatchHistoryTable();
  const sql = ready ? getSqlClient() : null;
  const safeTs = Math.max(Date.now(), Math.floor(updatedAtMs || Date.now()));
  const iso = new Date(safeTs).toISOString();

  if (sql && UUID_RE.test(userId)) {
    try {
      await sql`
        UPDATE public.user_watch_history
        SET
          position_seconds = CASE WHEN duration_seconds > 0 THEN duration_seconds ELSE GREATEST(position_seconds, ${MIN_WATCH_HISTORY_SECONDS}) END,
          watched_seconds = GREATEST(watched_seconds, ${MIN_WATCH_HISTORY_SECONDS}),
          finished = true,
          finished_at = ${iso}::timestamptz,
          last_watched_at = ${iso}::timestamptz,
          hidden_from_row = false,
          removed_from_continue = false,
          updated_at_ms = GREATEST(updated_at_ms + 1, ${safeTs}),
          updated_at = now()
        WHERE user_id = ${userId}::uuid
          AND item_key = ${itemKey}
      `;
      return listUserWatchHistory(userId);
    } catch {
      // Fall through
    }
  }

  const fallback = loadLocalFallbackMap();
  const existing = fallback.get(userId) ?? [];
  const next = existing.map((item) =>
    item.itemKey === itemKey
      ? {
          ...item,
          positionSeconds:
            item.durationSeconds > 0
              ? item.durationSeconds
              : Math.max(item.positionSeconds, MIN_WATCH_HISTORY_SECONDS),
          watchedSeconds: Math.max(item.watchedSeconds ?? 0, MIN_WATCH_HISTORY_SECONDS),
          finished: true,
          finishedAt: iso,
          lastWatchedAt: iso,
          hiddenFromRow: false,
          removedFromContinue: false,
          updatedAtMs: Math.max(safeTs, item.updatedAtMs + 1),
        }
      : item,
  );
  fallback.set(userId, next);
  saveLocalFallbackMap(fallback);
  return next;
}

export async function clearUserWatchHistory(userId: string): Promise<WatchHistoryItem[]> {
  if (!userId) return [];
  const ready = await ensureWatchHistoryTable();
  const sql = ready ? getSqlClient() : null;
  if (sql && UUID_RE.test(userId)) {
    try {
      await sql`DELETE FROM public.user_watch_history WHERE user_id = ${userId}::uuid`;
    } catch {
      // Fall through
    }
  }
  try {
    await supabaseAdmin.from("watch_history").delete().eq("user_id", userId);
  } catch {
    // Non-fatal
  }
  const fallback = loadLocalFallbackMap();
  fallback.set(userId, []);
  saveLocalFallbackMap(fallback);
  return [];
}

/**
 * Pure filter & Continue Watching resolver that enforces:
 * - No unpublished/hidden titles (movies & series checked against `published` / catalog visibility flags).
 * - Content preference filtering (`translated` vs `non_translated`).
 * - New-episode revival (rule 9) when `seriesCatalogMap` has episodes beyond the user's finished episode.
 * - Zero video/playback links ever returned.
 */
export function buildSafeContinueWatchingList(
  items: readonly WatchHistoryItem[],
  options: {
    catalog?: WatchCatalogKind | "all";
    mediaType?: WatchMediaType | "all";
    limit?: number;
    unpublishedSlugs?: ReadonlySet<string>;
    unpublishedIds?: ReadonlySet<string>;
    seriesCatalogMap?: ReadonlyMap<string, readonly SeriesEpisodeRef[]>;
  },
): ContinueWatchingEntry[] {
  const hiddenSlugs = options.unpublishedSlugs;
  const hiddenIds = options.unpublishedIds;

  const visibleItems = items.filter((item) => {
    if (item.removedFromHistory) return false;
    if (item.slug && hiddenSlugs?.has(item.slug)) return false;
    if (item.seriesSlug && hiddenSlugs?.has(item.seriesSlug)) return false;
    if (item.contentId && hiddenIds?.has(item.contentId)) return false;
    return true;
  });

  const computed = computeContinueWatching(visibleItems, {
    catalog: options.catalog ?? "all",
    mediaType: options.mediaType ?? "all",
    limit: options.limit ?? DEFAULT_CONTINUE_WATCHING_LIMIT,
    ...(options.seriesCatalogMap ? { seriesCatalogMap: options.seriesCatalogMap } : {}),
  });

  // Explicit allowlist projection ensures zero video/playback URLs can ever leak
  return computed.map((entry) => ({
    itemKey: entry.itemKey,
    mediaType: entry.mediaType,
    catalog: entry.catalog,
    contentId: entry.contentId ?? null,
    episodeId: entry.episodeId ?? null,
    slug: entry.slug ?? null,
    detailPath: entry.detailPath ?? null,
    seriesKey: entry.seriesKey ?? null,
    seriesSlug: entry.seriesSlug ?? null,
    seriesTitle: entry.seriesTitle ?? null,
    title: entry.title,
    episodeTitle: entry.episodeTitle ?? null,
    posterUrl: entry.posterUrl ?? null,
    thumbnailUrl: entry.thumbnailUrl ?? null,
    watchUrl: entry.watchUrl,
    detailUrl: entry.detailUrl,
    seasonNumber: entry.seasonNumber ?? null,
    episodeNumber: entry.episodeNumber ?? null,
    nextEpisode: entry.nextEpisode ?? null,
    positionSeconds: entry.positionSeconds,
    durationSeconds: entry.durationSeconds,
    ...(entry.watchedSeconds !== undefined ? { watchedSeconds: entry.watchedSeconds } : {}),
    finished: Boolean(entry.finished),
    finishedAt: entry.finishedAt ?? null,
    lastWatchedAt: entry.lastWatchedAt ?? null,
    updatedAtMs: entry.updatedAtMs,
    removedFromContinue: Boolean(entry.removedFromContinue),
    hiddenFromRow: Boolean(entry.hiddenFromRow),
    removedFromHistory: Boolean(entry.removedFromHistory),
    progressPercent: entry.progressPercent,
    remainingSeconds: entry.remainingSeconds,
    remainingLabel: entry.remainingLabel,
    resumePositionSeconds: entry.resumePositionSeconds,
    isNextEpisodeOffer: entry.isNextEpisodeOffer,
    ...(entry.isNewEpisodeReturn ? { isNewEpisodeReturn: true } : {}),
    sourceItemKey: entry.sourceItemKey,
    ariaLabel: entry.ariaLabel,
  }));
}

/**
 * Single batched server loader returning ready-to-draw Continue Watching items
 * with unpublished-title filtering, content-preference scoping, and new-episode detection.
 * NEVER returns playback or video URLs.
 */
export async function getServerContinueWatching(
  userId: string,
  options?: {
    catalog?: WatchCatalogKind | "all";
    mediaType?: WatchMediaType | "all";
    limit?: number;
  },
): Promise<ContinueWatchingEntry[]> {
  if (!userId) return [];

  const allItems = await listUserWatchHistory(userId);
  if (allItems.length === 0) return [];

  const movieSlugs = Array.from(
    new Set(
      allItems
        .filter((i) => i.mediaType === "movie" && i.catalog === "translated" && i.slug)
        .map((i) => i.slug!),
    ),
  );
  const seriesSlugs = Array.from(
    new Set(
      allItems
        .filter((i) => i.mediaType === "episode" && i.catalog === "translated" && i.seriesSlug)
        .map((i) => i.seriesSlug!),
    ),
  );

  const unpublishedSlugs = new Set<string>();
  const unpublishedIds = new Set<string>();
  const seriesCatalogMap = new Map<string, SeriesEpisodeRef[]>();

  // Batched visibility & episode-freshness check (2 queries max total, never per-card)
  const [moviesRes, seriesRes] = await Promise.all([
    movieSlugs.length > 0
      ? supabaseAdmin
          .from("movies")
          .select("id, slug, published, yocinema_id, munowatch_id, poster_url")
          .in("slug", movieSlugs.slice(0, 100))
      : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
    seriesSlugs.length > 0
      ? supabaseAdmin
          .from("series")
          .select(
            "id, slug, published, yocinema_id, munowatch_id, munowatch_series_code, poster_url, episodes(id, season_number, episode_number, title, thumbnail_url)",
          )
          .in("slug", seriesSlugs.slice(0, 60))
      : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
  ]);

  for (const m of (moviesRes.data ?? []) as Array<Record<string, unknown>>) {
    const slug = String(m["slug"] ?? "");
    const id = String(m["id"] ?? "");
    if (!isVisiblePublicCatalogRecord(m)) {
      if (slug) unpublishedSlugs.add(slug);
      if (id) unpublishedIds.add(id);
    }
  }

  for (const s of (seriesRes.data ?? []) as Array<Record<string, unknown>>) {
    const slug = String(s["slug"] ?? "");
    const id = String(s["id"] ?? "");
    if (!isVisiblePublicCatalogRecord(s)) {
      if (slug) unpublishedSlugs.add(slug);
      if (id) unpublishedIds.add(id);
      continue;
    }
    const eps = Array.isArray(s["episodes"]) ? (s["episodes"] as Array<Record<string, unknown>>) : [];
    if (slug && eps.length > 0) {
      seriesCatalogMap.set(
        `series:${slug}`,
        eps
          .map((ep) => ({
            episodeId: String(ep["id"] ?? ""),
            seasonNumber: Math.max(1, Number(ep["season_number"] ?? 1)),
            episodeNumber: Math.max(1, Number(ep["episode_number"] ?? 1)),
            title: String(ep["title"] ?? `Episode ${ep["episode_number"] ?? 1}`),
            watchUrl: `/watch/episode/${encodeURIComponent(String(ep["id"] ?? ""))}`,
            thumbnailUrl: ep["thumbnail_url"] ? String(ep["thumbnail_url"]) : null,
          }))
          .filter((ep) => Boolean(ep.episodeId)),
      );
    }
  }

  return buildSafeContinueWatchingList(allItems, {
    catalog: options?.catalog ?? "all",
    mediaType: options?.mediaType ?? "all",
    limit: options?.limit ?? DEFAULT_CONTINUE_WATCHING_LIMIT,
    unpublishedSlugs,
    unpublishedIds,
    seriesCatalogMap,
  });
}

export type TitleStatusRequest = {
  key: string;
  contentId?: string | null | undefined;
  slug?: string | null | undefined;
  detailPath?: string | null | undefined;
  seriesSlug?: string | null | undefined;
  mediaType?: "movie" | "series" | "episode" | undefined;
};

/**
 * Batch lookup returning watched / in-progress state for a list of title identifiers in a single read.
 * Never returns video links.
 */
export async function getServerBatchTitleProgress(
  userId: string,
  titles: readonly TitleStatusRequest[],
): Promise<Record<string, TitleProgressState>> {
  const out: Record<string, TitleProgressState> = {};
  if (!userId || titles.length === 0) return out;
  const items = await listUserWatchHistory(userId);
  for (const t of titles.slice(0, 200)) {
    out[t.key] = resolveTitleProgressState(items, {
      contentId: t.contentId ?? null,
      slug: t.slug ?? null,
      detailPath: t.detailPath ?? null,
      seriesSlug: t.seriesSlug ?? null,
      mediaType: t.mediaType ?? "movie",
    });
  }
  return out;
}
