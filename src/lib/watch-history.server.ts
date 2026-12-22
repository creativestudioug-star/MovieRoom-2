// Server-only cross-device watch-history persistence service.
// Stores full movie & episode playback history per authenticated user in PostgreSQL (`public.user_watch_history`)
// with monotonic `updated_at_ms` protection so older progress can never overwrite newer progress.
// Also mirrors valid Supabase UUID movie/episode rows to `public.watch_history` for Android/TV sync.

import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import {
  mergeWatchHistoryItems,
  normalizeWatchHistoryItem,
  type WatchHistoryItem,
} from "./watch-history";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export const USER_WATCH_HISTORY_SETUP_SQL = `
CREATE TABLE IF NOT EXISTS public.user_watch_history (
  user_id uuid NOT NULL,
  item_key text NOT NULL,
  media_type text NOT NULL CHECK (media_type IN ('movie', 'episode')),
  catalog text NOT NULL DEFAULT 'translated' CHECK (catalog IN ('translated', 'non_translated')),
  content_id text NULL,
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
  updated_at_ms bigint NOT NULL DEFAULT 0,
  removed_from_continue boolean NOT NULL DEFAULT false,
  removed_from_history boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_key)
);
CREATE INDEX IF NOT EXISTS user_watch_history_user_updated_idx
  ON public.user_watch_history (user_id, updated_at_ms DESC);
ALTER TABLE public.user_watch_history ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'user_watch_history'
      AND policyname = 'user_watch_history_own_all'
  ) THEN
    CREATE POLICY user_watch_history_own_all ON public.user_watch_history
      FOR ALL TO authenticated
      USING (auth.uid() = user_id)
      WITH CHECK (auth.uid() = user_id);
  END IF;
END $$;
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
  updated_at_ms: string | number;
  removed_from_continue: boolean;
  removed_from_history: boolean;
};

function rowToItem(row: DbHistoryRow): WatchHistoryItem | null {
  let nextEp = row.next_episode;
  if (typeof nextEp === "string") {
    try {
      nextEp = JSON.parse(nextEp);
    } catch {
      nextEp = null;
    }
  }
  return normalizeWatchHistoryItem({
    itemKey: row.item_key,
    mediaType: row.media_type === "episode" ? "episode" : "movie",
    catalog: row.catalog === "non_translated" ? "non_translated" : "translated",
    contentId: row.content_id,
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
    updatedAtMs: Number(row.updated_at_ms) || 0,
    removedFromContinue: Boolean(row.removed_from_continue),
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
          item_key, media_type, catalog, content_id, slug, detail_path,
          series_key, series_slug, series_title, title, episode_title,
          poster_url, thumbnail_url, watch_url, detail_url,
          season_number, episode_number, next_episode,
          position_seconds, duration_seconds, updated_at_ms,
          removed_from_continue, removed_from_history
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
        // Monotonic upsert: NEVER allow older updated_at_ms to overwrite newer progress
        await sql`
          INSERT INTO public.user_watch_history (
            user_id, item_key, media_type, catalog, content_id, slug, detail_path,
            series_key, series_slug, series_title, title, episode_title,
            poster_url, thumbnail_url, watch_url, detail_url,
            season_number, episode_number, next_episode,
            position_seconds, duration_seconds, updated_at_ms,
            removed_from_continue, removed_from_history, updated_at
          ) VALUES (
            ${userId}::uuid,
            ${item.itemKey},
            ${item.mediaType},
            ${item.catalog},
            ${item.contentId ?? null},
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
            ${item.updatedAtMs},
            ${Boolean(item.removedFromContinue)},
            ${Boolean(item.removedFromHistory)},
            now()
          )
          ON CONFLICT (user_id, item_key) DO UPDATE SET
            media_type = EXCLUDED.media_type,
            catalog = EXCLUDED.catalog,
            content_id = COALESCE(EXCLUDED.content_id, public.user_watch_history.content_id),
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
          removedFromHistory: scope === "history" ? true : Boolean(item.removedFromHistory),
          updatedAtMs: Math.max(safeTs, item.updatedAtMs + 1),
        }
      : item,
  );
  fallback.set(userId, next);
  saveLocalFallbackMap(fallback);
  return next;
}
