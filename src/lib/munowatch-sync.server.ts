// Server-only Munowatch catalog auto-sync, statistics aggregator, and scheduler.
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { MUNOWATCH_API_DISCONNECTED } from "./catalog";
import {
  buildMunowatchVideoRef,
  clearMunowatchRecentErrors,
  clearMunowatchUnavailableCache,
  extractDirectMunowatchPlayUrl,
  extractMunowatchExplicitReleaseYear,
  extractMunowatchIdFromPlaceholder,
  extractReleaseYearFromPlayUrl,
  extractReleaseYearFromTitle,
  fetchMunowatchChannels,
  fetchMunowatchDashboard,
  fetchMunowatchMovie,
  fetchMunowatchSeries,
  getMunowatchBaseUrlOverride,
  getMunowatchSyncIntervalMinutes,
  isMunowatchApiKeyConfigured,
  isMunowatchMovieUnavailable,
  isMunowatchPlaceholderDescription,
  isMunowatchPlaceholderTitle,
  isMunowatchPlaceholderVj,
  isSafeMunowatchMediaUrl,
  isSoftwatchBackupAvailable,
  isSoftwatchBackupPrimaryMode,
  isValidMunowatchReleaseYear,
  MunowatchApiError,
  munowatchApiKey,
  munowatchBaseUrl,
  normalizeMunowatchBaseUrl,
  normalizeTitleForYearMatch,
  normalizeVjName,
  parseMunowatchDurationMinutes,
  parseMunowatchQualities,
  parseMunowatchSizeBytes,
  resolveMunowatchPlayUrl,
  resolveMunowatchReleaseYear,
  sanitizeMunowatchImageUrl,
  scrubMunowatchSecrets,
  searchMunowatch,
  seedMunowatchChannelPlayUrlCache,
  seedMunowatchPlayUrlCache,
  setMunowatchBaseUrlOverride,
  type MunowatchChannel,
  type MunowatchDashboardItem,
  type MunowatchDashboardResponse,
  type MunowatchMovieDetail,
  type MunowatchSeriesDetail,
  type MunowatchSeriesEpisode,
} from "./munowatch.server";

export type MunowatchSyncTrigger = "manual" | "scheduled" | "boot" | "search";

export type MunowatchSyncResult = {
  logId: string;
  status: "success" | "partial" | "failed";
  triggerType: MunowatchSyncTrigger;
  moviesSynced: number;
  seriesSynced: number;
  seasonsSynced: number;
  episodesSynced: number;
  channelsSynced: number;
  newlyAdded: number;
  newTitles: Array<{ id: string; title: string; kind: "movie" | "series"; vj: string }>;
  latestUpstreamTimestamp: string | null;
  errors: string[];
};

export type MunowatchAnalytics = {
  baseUrl: string;
  today: {
    date: string;
    moviesAddedToday: number;
    seriesAddedToday: number;
    episodesAddedToday: number;
    totalAddedToday: number;
    itemsUpdatedToday: number;
    syncRunsToday: number;
    latestUpstreamTimestamp: string | null;
    newTitlesToday: Array<{
      id: string;
      slug: string;
      title: string;
      kind: "movie" | "series";
      vjName: string;
      section: string;
      posterUrl: string;
      createdAt: string;
    }>;
  };
  totals: {
    totalMovies: number;
    munowatchMovies: number;
    totalSeries: number;
    munowatchSeries: number;
    totalEpisodes: number;
    munowatchEpisodes: number;
    liveChannelsCount: number;
    totalLiveViewers: number;
    uniqueVjsCount: number;
    sectionsCount: number;
    estimatedTotalGb: number;
  };
  vjs: Array<{
    name: string;
    movieCount: number;
    seriesCount: number;
    totalCount: number;
    sections: string[];
    samplePoster: string;
  }>;
  sections: Array<{
    name: string;
    slug: string;
    count: number;
  }>;
  channels: Array<{
    id: string;
    external_id: string;
    name: string;
    category: string;
    bitrate: string;
    resolution: string;
    current_show: string;
    vj_name: string;
    viewers: string;
    thumbnail_url: string;
    playing_url: string;
    synced_at: string;
  }>;
  scheduler: {
    enabled: boolean;
    intervalMinutes: number;
    schedulerActive: boolean;
    isSyncing: boolean;
    lastSyncAt: string | null;
    lastSyncStatus: string | null;
    nextEstimatedSyncAt: string | null;
  };
  logs: Array<{
    id: string;
    started_at: string;
    finished_at: string | null;
    status: string;
    trigger_type: string;
    movies_synced: number;
    series_synced: number;
    seasons_synced: number;
    episodes_synced: number;
    channels_synced: number;
    newly_added: number;
    new_titles: Array<{ id: string; title: string; kind: string; vj: string }>;
    stats_snapshot: { latestUpstreamTimestamp?: string | null } | null;
    errors: string[];
    last_error: string | null;
  }>;
};

let activeMunowatchSync: Promise<MunowatchSyncResult> | null = null;
let munowatchSchedulerStarted = false;
let munowatchSchedulerStartedAtMs = 0;
let munowatchLastSyncAt: string | null = null;
let munowatchLastSyncStatus: string | null = null;
let scheduledRunCounter = 0;

const BASE_URL_CONFIG_TTL_MS = 60_000;
let baseUrlConfigLoadedAtMs = 0;
let consecutiveUpstreamOfflineCount = 0;
let upstreamOfflineBackoffUntilMs = 0;
let lastObservedApiKeyFingerprint: string | null = null;

function resetBackoffIfApiKeyChanged(): void {
  const key = munowatchApiKey();
  const fingerprint = key
    ? createHash("sha256").update(key).digest("hex").slice(0, 16)
    : null;
  if (fingerprint !== lastObservedApiKeyFingerprint) {
    lastObservedApiKeyFingerprint = fingerprint;
    consecutiveUpstreamOfflineCount = 0;
    upstreamOfflineBackoffUntilMs = 0;
    clearMunowatchRecentErrors();
  }
}

/**
 * Loads the persisted Admin Munowatch upstream proxy base URL override (if any)
 * from `munowatch_sync_logs` (`trigger_type = "config"`) with a 60s in-memory cache.
 */
export async function ensureMunowatchBaseUrlLoaded(
  admin?: SupabaseClient<Database>,
  opts: { force?: boolean } = {},
): Promise<string> {
  const isTest = typeof process !== "undefined" && Boolean(process.env["VITEST"]);
  if (isTest && !admin) return munowatchBaseUrl();
  if (!opts.force && Date.now() - baseUrlConfigLoadedAtMs < BASE_URL_CONFIG_TTL_MS) {
    return munowatchBaseUrl();
  }

  try {
    const db = admin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;
    const { data, error } = await db
      .from("munowatch_sync_logs")
      .select("stats_snapshot")
      .eq("trigger_type", "config")
      .order("started_at", { ascending: false })
      .limit(1);

    baseUrlConfigLoadedAtMs = Date.now();
    if (!error && data && data.length > 0) {
      const snapshot = data[0]?.stats_snapshot as Record<string, unknown> | null | undefined;
      if (snapshot && "apiBaseUrl" in snapshot) {
        const raw = snapshot["apiBaseUrl"];
        if (typeof raw === "string" && raw.trim()) {
          const normalized = normalizeMunowatchBaseUrl(raw);
          if (normalized) setMunowatchBaseUrlOverride(normalized);
        } else {
          setMunowatchBaseUrlOverride(null);
        }
      }
    }
  } catch {
    baseUrlConfigLoadedAtMs = Date.now();
  }

  return munowatchBaseUrl();
}

async function fetchAllRowsPaginated<T>(
  fetchPage: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: { message?: string } | null }>,
  pageSize = 1000,
  maxPages = 50,
): Promise<{ data: T[]; error: { message?: string } | null }> {
  const rows: T[] = [];
  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    const res = await fetchPage(from, to);
    if (res.error) {
      return { data: rows, error: res.error };
    }
    const batch = Array.isArray(res.data) ? res.data : [];
    rows.push(...batch);
    if (batch.length < pageSize) break;
  }
  return { data: rows, error: null };
}

/**
 * Validates and persists a custom HTTPS Munowatch proxy base URL (or resets to env/default when null).
 * Clears error/unavailable caches and resets offline backoff so syncs resume immediately.
 */
export async function saveMunowatchBaseUrlOverride(
  rawUrl: string | null,
  admin?: SupabaseClient<Database>,
): Promise<{ baseUrl: string; isOverride: boolean }> {
  const normalized = setMunowatchBaseUrlOverride(rawUrl);
  const db = admin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;
  const { invalidateCatalogCache } = await import("./cache.server");
  const nowIso = new Date().toISOString();

  try {
    const schemaSupport = await detectMunowatchSchemaSupport(db);
    if (schemaSupport.hasLogsTable) {
      await db.from("munowatch_sync_logs").insert({
        started_at: nowIso,
        finished_at: nowIso,
        status: "success",
        trigger_type: "config",
        movies_synced: 0,
        series_synced: 0,
        seasons_synced: 0,
        episodes_synced: 0,
        channels_synced: 0,
        newly_added: 0,
        new_titles: [],
        stats_snapshot: { apiBaseUrl: normalized },
        errors: [],
        last_error: null,
      });
    }
  } catch {
    // Even if DB log table isn't migrated yet, keep runtime override active for this instance
  }

  baseUrlConfigLoadedAtMs = Date.now();
  consecutiveUpstreamOfflineCount = 0;
  upstreamOfflineBackoffUntilMs = 0;
  clearMunowatchRecentErrors();
  clearMunowatchUnavailableCache();
  invalidateCatalogCache();

  return {
    baseUrl: munowatchBaseUrl(),
    isOverride: getMunowatchBaseUrlOverride() !== null,
  };
}

const ROTATING_DISCOVERY_QUERIES = ["a", "e", "i", "o", "u", "the", "vj", "man", "love", "war"];

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "title"
  );
}

const GENRE_SECTIONS = new Map<string, string>([
  ["action", "Action"],
  ["sci fi", "Sci-Fi"],
  ["sci-fi", "Sci-Fi"],
  ["science fiction", "Sci-Fi"],
  ["romance", "Romance"],
  ["horror", "Horror"],
  ["drama", "Drama"],
  ["comedy", "Comedy"],
  ["thriller", "Thriller"],
  ["animation", "Animation"],
]);

function inferGenreFromSection(section?: string | null): string | null {
  if (!section) return null;
  const clean = section.trim().toLowerCase();
  return GENRE_SECTIONS.get(clean) ?? null;
}

function isSeriesItem(item: {
  media_type?: string | null;
  type?: string | null;
  is_series?: boolean | null;
}): boolean {
  if (item.is_series === true) return true;
  const t = (item.media_type ?? item.type ?? "").toString().trim().toUpperCase();
  return t === "SERIES" || t === "SERIE" || t === "TV" || t === "SHOW";
}

function parseViewersCount(raw?: string | null): number {
  if (!raw) return 0;
  const s = raw.trim().toUpperCase();
  const num = Number.parseFloat(s.replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(num)) return 0;
  if (s.includes("K")) return Math.round(num * 1000);
  if (s.includes("M")) return Math.round(num * 1_000_000);
  return Math.round(num);
}

type MunowatchSchemaSupport = {
  hasColumns: boolean;
  hasLogsTable: boolean;
  hasChannelsTable: boolean;
};

let cachedSchemaSupport: { value: MunowatchSchemaSupport; expiresAt: number } | null = null;

async function detectMunowatchSchemaSupport(
  admin: SupabaseClient<Database>,
): Promise<MunowatchSchemaSupport> {
  const bypassCache = typeof process !== "undefined" && Boolean(process.env["VITEST"]);
  if (!bypassCache && cachedSchemaSupport && Date.now() < cachedSchemaSupport.expiresAt) {
    return cachedSchemaSupport.value;
  }
  const [colRes, logRes, chanRes] = await Promise.all([
    admin.from("movies").select("id, munowatch_id").limit(1),
    admin.from("munowatch_sync_logs").select("id").limit(1),
    admin.from("munowatch_live_channels").select("id").limit(1),
  ]);
  const value: MunowatchSchemaSupport = {
    hasColumns: !colRes.error,
    hasLogsTable: !logRes.error,
    hasChannelsTable: !chanRes.error,
  };
  if (!bypassCache) {
    cachedSchemaSupport = { value, expiresAt: Date.now() + 5 * 60_000 };
  }
  return value;
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx];
      if (item !== undefined) {
        await worker(item);
      }
    }
  });
  await Promise.all(workers);
}

export type SyncedLiveChannelRow = MunowatchAnalytics["channels"][number];

function mapUpstreamChannelToRow(c: MunowatchChannel, syncedAt: string): SyncedLiveChannelRow {
  const externalId = String(c.id);
  return {
    id: externalId,
    external_id: externalId,
    name: c.name || `Channel ${externalId}`,
    category: c.category ?? "",
    bitrate: c.bitrate ?? "",
    resolution: c.resolution ?? "",
    current_show: c.currentShow ?? "",
    vj_name: normalizeVjName(c.vj),
    viewers: c.viewers ?? "",
    thumbnail_url: sanitizeMunowatchImageUrl(c.thumbnail),
    playing_url: c.playingurl && isSafeMunowatchMediaUrl(c.playingurl) ? c.playingurl.trim() : "",
    synced_at: syncedAt,
  };
}

const LIVE_CHANNELS_CACHE_KEY = "munowatch:live-channels:v1";

export async function syncMunowatchChannelsOnly(
  admin?: SupabaseClient<Database>,
): Promise<MunowatchChannel[]> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { catalogCache } = await import("./cache.server");
  const db = admin ?? supabaseAdmin;
  const channels = await fetchMunowatchChannels();
  const nowIso = new Date().toISOString();

  // Pre-warm playUrlCache so clicking Watch Live starts immediately
  await Promise.all(
    channels.map((c) =>
      c.playingurl && isSafeMunowatchMediaUrl(c.playingurl)
        ? seedMunowatchChannelPlayUrlCache(String(c.id), c.playingurl)
        : Promise.resolve(),
    ),
  );

  const syncedRows = channels.map((c) => mapUpstreamChannelToRow(c, nowIso));

  const { error: checkErr } = await db.from("munowatch_live_channels").select("id").limit(1);
  if (!checkErr && syncedRows.length > 0) {
    const dbRows = syncedRows.map((row) => ({
      external_id: row.external_id,
      name: row.name,
      category: row.category,
      bitrate: row.bitrate,
      resolution: row.resolution,
      current_show: row.current_show,
      vj_name: row.vj_name,
      viewers: row.viewers,
      thumbnail_url: row.thumbnail_url,
      playing_url: row.playing_url,
      synced_at: nowIso,
      updated_at: nowIso,
    }));
    await db.from("munowatch_live_channels").upsert(dbRows, { onConflict: "external_id" });
  }

  // Always update shared SWR cache so Live TV is immediately available even before optional DB migration
  catalogCache.invalidate(LIVE_CHANNELS_CACHE_KEY);
  catalogCache.invalidate("munowatch:public-showcase:v1");
  await catalogCache.getOrLoad(
    LIVE_CHANNELS_CACHE_KEY,
    async () => syncedRows,
    { ttlMs: 1000 * 60 * 2, staleTtlMs: 1000 * 60 * 15 },
  );

  return channels;
}

/**
 * Returns synced Live TV channels from `munowatch_live_channels` when populated,
 * seamlessly syncing & SWR-caching from Munowatch `/api/channels` when the table
 * is empty or not yet created in Supabase.
 */
export async function getSyncedMunowatchChannels(
  admin?: SupabaseClient<Database>,
  opts: { forceRefresh?: boolean; hasChannelsTable?: boolean } = {},
): Promise<SyncedLiveChannelRow[]> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { catalogCache } = await import("./cache.server");
  const db = admin ?? supabaseAdmin;
  await ensureMunowatchBaseUrlLoaded(db);

  if (opts.forceRefresh) {
    catalogCache.invalidate(LIVE_CHANNELS_CACHE_KEY);
    const live = await syncMunowatchChannelsOnly(db);
    const nowIso = new Date().toISOString();
    return live.map((c) => mapUpstreamChannelToRow(c, nowIso));
  }

  if (opts.hasChannelsTable !== false) {
    const { data, error } = await db
      .from("munowatch_live_channels")
      .select("*")
      .order("external_id");
    if (!error && data && data.length > 0) {
      return (data as unknown as SyncedLiveChannelRow[]).map((row) => ({
        ...row,
        vj_name: normalizeVjName(row.vj_name),
        thumbnail_url: sanitizeMunowatchImageUrl(row.thumbnail_url),
      }));
    }
  }

  return catalogCache.getOrLoad(
    LIVE_CHANNELS_CACHE_KEY,
    async () => {
      const live = await syncMunowatchChannelsOnly(db).catch(() => [] as MunowatchChannel[]);
      const nowIso = new Date().toISOString();
      return live.map((c) => mapUpstreamChannelToRow(c, nowIso));
    },
    { ttlMs: 1000 * 60 * 2, staleTtlMs: 1000 * 60 * 15 },
  );
}

type CollectedItem = {
  id: string;
  title: string;
  image: string;
  vjName: string;
  quality: string;
  durationMinutes: number;
  isSeries: boolean;
  seriesCode: string | null;
  sections: Set<string>;
  description: string;
  size: string;
  timestamp: string | null;
  playingUrl: string;
  releaseYear: number | null;
};

function mergeDashboardItem(
  map: Map<string, CollectedItem>,
  raw: MunowatchDashboardItem,
  sectionName?: string,
) {
  const id = String(raw.id ?? "").trim();
  if (!id || !raw.title) return;
  const cleanTitle = raw.title.trim();
  const cleanSection = (sectionName || raw.category_name || raw.section || "").trim();
  const existing = map.get(id);
  const parsedDuration = parseMunowatchDurationMinutes(raw.duration);
  const rawVj = normalizeVjName(raw.vj);
  const vjName = isMunowatchPlaceholderVj(rawVj) ? "" : rawVj;
  const img = sanitizeMunowatchImageUrl(raw.image);
  const isSeries = isSeriesItem(raw);
  const seriesCode = raw.series_code ? String(raw.series_code).trim() : null;
  const cleanDescription = isMunowatchPlaceholderDescription(raw.description)
    ? ""
    : (raw.description?.trim() ?? "");
  const cleanPlayUrl =
    raw.playingurl && isSafeMunowatchMediaUrl(raw.playingurl) ? raw.playingurl.trim() : "";
  const explicitYear =
    extractMunowatchExplicitReleaseYear(raw) ?? extractReleaseYearFromTitle(cleanTitle);

  if (existing) {
    if (isMunowatchPlaceholderTitle(existing.title) && !isMunowatchPlaceholderTitle(cleanTitle)) {
      existing.title = cleanTitle;
    }
    if (cleanSection) existing.sections.add(cleanSection);
    if (!existing.image && img) existing.image = img;
    if (!existing.vjName && vjName) existing.vjName = vjName;
    if (!existing.quality && raw.quality) existing.quality = raw.quality.trim();
    if (!existing.durationMinutes && parsedDuration) existing.durationMinutes = parsedDuration;
    if (isSeries) existing.isSeries = true;
    if (!existing.seriesCode && seriesCode) existing.seriesCode = seriesCode;
    if (!existing.description && cleanDescription) existing.description = cleanDescription;
    if (!existing.size && raw.size) existing.size = raw.size.trim();
    if (!existing.timestamp && raw.timestamp) existing.timestamp = raw.timestamp.trim();
    if (!existing.playingUrl && cleanPlayUrl) existing.playingUrl = cleanPlayUrl;
    if (existing.releaseYear === null && explicitYear !== null) existing.releaseYear = explicitYear;
    return;
  }

  const sections = new Set<string>();
  if (cleanSection) sections.add(cleanSection);

  map.set(id, {
    id,
    title: cleanTitle,
    image: img,
    vjName,
    quality: raw.quality?.trim() ?? "",
    durationMinutes: parsedDuration || (isSeries ? 45 : 90),
    isSeries,
    seriesCode,
    sections,
    description: cleanDescription,
    size: raw.size?.trim() ?? "",
    timestamp: raw.timestamp?.trim() ?? null,
    playingUrl: cleanPlayUrl,
    releaseYear: explicitYear,
  });
}

async function upsertSeriesFromDetail(params: {
  admin: SupabaseClient<Database>;
  hasMunowatchCols: boolean;
  detail: MunowatchSeriesDetail;
  fallbackItem?: CollectedItem;
  existingSeriesByMunoId: Map<
    string,
    { id: string; slug: string; munowatch_id?: string | null; release_year?: number | null }
  >;
  existingSeriesBySlug: Map<string, { id: string; slug: string; release_year?: number | null }>;
  knownCatalogYearByTitle?: ReadonlyMap<string, number>;
}): Promise<{
  seriesId: string;
  newlyAdded: boolean;
  seasonsSynced: number;
  episodesSynced: number;
}> {
  const {
    admin,
    hasMunowatchCols,
    detail,
    fallbackItem,
    existingSeriesByMunoId,
    existingSeriesBySlug,
    knownCatalogYearByTitle,
  } = params;
  const nowIso = new Date().toISOString();

  const rawEpisodes: Array<
    MunowatchSeriesEpisode & { parsedSeason: number; parsedEpisode: number }
  > = [];
  for (const s of detail.seasons ?? []) {
    const sn = Number(s.season ?? s.season_number ?? 1) || 1;
    for (const ep of s.episodes ?? []) {
      rawEpisodes.push({
        ...ep,
        parsedSeason: Number(ep.season ?? ep.season_number ?? sn) || sn,
        parsedEpisode: Number(ep.episode ?? ep.episode_number ?? 1) || 1,
      });
    }
  }
  if (rawEpisodes.length === 0) {
    for (const ep of detail.episodes ?? []) {
      rawEpisodes.push({
        ...ep,
        parsedSeason: Number(ep.season ?? ep.season_number ?? 1) || 1,
        parsedEpisode: Number(ep.episode ?? ep.episode_number ?? 1) || 1,
      });
    }
  }

  const title = (
    detail.base_name ||
    detail.title ||
    fallbackItem?.title ||
    ""
  ).trim();
  if (isMunowatchPlaceholderTitle(title)) {
    return { seriesId: "", newlyAdded: false, seasonsSynced: 0, episodesSynced: 0 };
  }
  const seriesCode =
    (detail.series_code ? String(detail.series_code).trim() : null) ||
    fallbackItem?.seriesCode ||
    (detail.seed_id ? String(detail.seed_id).trim() : null) ||
    fallbackItem?.id ||
    slugify(title);
  const munowatchSeriesId =
    (detail.seed_id ? String(detail.seed_id).trim() : null) || fallbackItem?.id || seriesCode;

  const baseSlug = detail.slug?.trim() || slugify(title);
  // Match existing series strictly by stable Munowatch ID / series code / ID-suffixed slug (never title-only slug)
  const existing =
    existingSeriesByMunoId.get(munowatchSeriesId) ??
    existingSeriesByMunoId.get(seriesCode) ??
    existingSeriesBySlug.get(`${baseSlug}-mw-${munowatchSeriesId}`) ??
    existingSeriesBySlug.get(`${baseSlug}-mw-${munowatchSeriesId.slice(-6)}`);

  const posterUrl = sanitizeMunowatchImageUrl(detail.image) || fallbackItem?.image || "";
  const candidateVj = normalizeVjName(detail.vj) || fallbackItem?.vjName || "";
  const vjName = isMunowatchPlaceholderVj(candidateVj) ? "" : candidateVj;
  const cleanDetailDesc = isMunowatchPlaceholderDescription(detail.description)
    ? ""
    : (detail.description?.trim() ?? "");

  const inferredGenre =
    Array.from(fallbackItem?.sections ?? [])
      .map((s) => inferGenreFromSection(s))
      .find((g): g is string => Boolean(g)) ?? "Drama";

  const firstEpisodeWithUrl = rawEpisodes.find((ep) => Boolean(ep.playingurl?.trim()));
  const resolvedSeriesYear = await resolveMunowatchReleaseYear({
    title,
    kind: "series",
    explicitSources: [
      detail,
      fallbackItem?.releaseYear ? { release_year: fallbackItem.releaseYear } : null,
      rawEpisodes[0] ?? null,
    ],
    playingUrl: firstEpisodeWithUrl?.playingurl ?? fallbackItem?.playingUrl ?? null,
    existingReleaseYear: existing?.release_year ?? null,
    knownCatalogYearByTitle,
  });

  const baseFields = {
    title,
    description:
      cleanDetailDesc ||
      fallbackItem?.description ||
      `${title}${vjName ? ` translated by VJ ${vjName}` : ""}.`,
    release_year: resolvedSeriesYear,
    rating: 7.5,
    genre: inferredGenre,
    country: "",
    vj_name: vjName,
    poster_url: posterUrl,
    backdrop_url: posterUrl,
    updated_at: nowIso,
    ...(hasMunowatchCols
      ? {
          munowatch_id: munowatchSeriesId,
          munowatch_series_code: seriesCode,
          munowatch_synced_at: nowIso,
        }
      : {}),
  };

  let seriesId = existing?.id;
  let newlyAdded = false;
  if (seriesId) {
    const { error: updErr } = await admin.from("series").update(baseFields).eq("id", seriesId);
    if (updErr) throw updErr;
  } else {
    const slug = `${baseSlug}-mw-${munowatchSeriesId}`;
    const { data: ins, error: insErr } = await admin
      .from("series")
      .insert({ ...baseFields, published: true, slug, is_featured: false })
      .select("id, slug")
      .single();
    if (insErr || !ins) {
      // Handle slug collision defensively
      const retrySlug = `${baseSlug}-mw-${crypto.randomUUID().slice(0, 6)}`;
      const { data: retryIns, error: retryErr } = await admin
        .from("series")
        .insert({ ...baseFields, published: true, slug: retrySlug, is_featured: false })
        .select("id, slug")
        .single();
      if (retryErr || !retryIns) {
        throw retryErr ?? insErr ?? new Error(`Failed inserting series ${title}`);
      }
      seriesId = retryIns.id;
      existingSeriesBySlug.set(retryIns.slug, { id: retryIns.id, slug: retryIns.slug });
    } else {
      seriesId = ins.id;
      existingSeriesBySlug.set(ins.slug, { id: ins.id, slug: ins.slug });
    }
    newlyAdded = true;
  }

  existingSeriesByMunoId.set(munowatchSeriesId, {
    id: seriesId,
    slug: existing?.slug ?? baseSlug,
    munowatch_id: munowatchSeriesId,
  });

  if (rawEpisodes.length === 0) {
    return { seriesId, newlyAdded, seasonsSynced: 0, episodesSynced: 0 };
  }

  const seasonNumbers = [...new Set(rawEpisodes.map((ep) => ep.parsedSeason))].sort(
    (a, b) => a - b,
  );
  const seasonIdByNumber = new Map<number, string>();
  let seasonsSynced = 0;

  for (const sn of seasonNumbers) {
    const matchingSeason = (detail.seasons ?? []).find(
      (s) => (Number(s.season ?? s.season_number ?? 1) || 1) === sn,
    );
    const seasonEp = rawEpisodes.find((ep) => ep.parsedSeason === sn);
    const seasonYear =
      extractMunowatchExplicitReleaseYear(seasonEp) ??
      extractReleaseYearFromTitle(matchingSeason?.title) ??
      extractReleaseYearFromPlayUrl(seasonEp?.playingurl) ??
      resolvedSeriesYear;
    const { data: sRow } = await admin
      .from("seasons")
      .upsert(
        {
          series_id: seriesId,
          season_number: sn,
          title: matchingSeason?.title?.trim() || `Season ${sn}`,
          poster_url: sanitizeMunowatchImageUrl(matchingSeason?.image) || posterUrl,
          release_year: seasonYear,
          updated_at: nowIso,
        },
        { onConflict: "series_id,season_number" },
      )
      .select("id")
      .single();
    if (sRow?.id) {
      seasonIdByNumber.set(sn, sRow.id);
      seasonsSynced++;
    }
  }

  // Preload existing episodes & media_sources for this series to skip unchanged writes (Item #28)
  const existingEpisodeSelect = hasMunowatchCols
    ? "id, season_id, season_number, episode_number, title, description, duration_minutes, thumbnail_url, munowatch_episode_id, munowatch_series_code, munowatch_size"
    : "id, season_id, season_number, episode_number, title, description, duration_minutes, thumbnail_url";
  const { data: existingEpRows } = await admin
    .from("episodes")
    .select(existingEpisodeSelect)
    .eq("series_id", seriesId);

  type ExistingEpRow = {
    id: string;
    season_id: string | null;
    season_number: number;
    episode_number: number;
    title: string | null;
    description: string | null;
    duration_minutes: number | null;
    thumbnail_url: string | null;
    munowatch_episode_id?: string | null;
    munowatch_series_code?: string | null;
    munowatch_size?: string | null;
  };
  const existingEpByKey = new Map<string, ExistingEpRow>();
  for (const row of (existingEpRows ?? []) as unknown as ExistingEpRow[]) {
    existingEpByKey.set(`${row.season_number}:${row.episode_number}`, row);
  }

  const existingEpIds = [...existingEpByKey.values()].map((r) => r.id);
  const existingSrcSelect = hasMunowatchCols
    ? "id, episode_id, bunny_video_id, video_url, munowatch_movie_id, munowatch_series_code"
    : "id, episode_id, bunny_video_id, video_url";
  type ExistingSrcRow = {
    id: string;
    episode_id: string | null;
    bunny_video_id: string | null;
    video_url: string | null;
    munowatch_movie_id?: string | null;
    munowatch_series_code?: string | null;
  };
  const existingSrcByEpId = new Map<string, ExistingSrcRow>();
  if (existingEpIds.length > 0) {
    for (let i = 0; i < existingEpIds.length; i += 200) {
      const { data: srcRows } = await admin
        .from("media_sources")
        .select(existingSrcSelect)
        .in("episode_id", existingEpIds.slice(i, i + 200));
      for (const sRow of (srcRows ?? []) as unknown as ExistingSrcRow[]) {
        if (sRow.episode_id) existingSrcByEpId.set(sRow.episode_id, sRow);
      }
    }
  }

  let episodesSynced = 0;
  for (const ep of rawEpisodes) {
    const epExternalId = ep.id ? String(ep.id).trim() : "";
    const epSeriesCode = ep.series_code ? String(ep.series_code).trim() : seriesCode;
    const epDuration = parseMunowatchDurationMinutes(ep.duration) || 45;
    const epThumb = sanitizeMunowatchImageUrl(ep.image) || posterUrl;
    const desiredSeasonId = seasonIdByNumber.get(ep.parsedSeason) ?? null;
    const desiredTitle = ep.title?.trim() || `Season ${ep.parsedSeason} Episode ${ep.parsedEpisode}`;
    const desiredDesc = ep.description?.trim() || "";
    const desiredSize = ep.size?.trim() || "";

    const existingEp = existingEpByKey.get(`${ep.parsedSeason}:${ep.parsedEpisode}`);

    const epFields = {
      series_id: seriesId,
      season_id: desiredSeasonId,
      season_number: ep.parsedSeason,
      episode_number: ep.parsedEpisode,
      title: desiredTitle,
      description: desiredDesc,
      duration_minutes: epDuration,
      thumbnail_url: epThumb,
      updated_at: nowIso,
      ...(hasMunowatchCols
        ? {
            munowatch_episode_id: epExternalId || null,
            munowatch_series_code: epSeriesCode,
            munowatch_size: desiredSize,
            munowatch_synced_at: nowIso,
          }
        : {}),
    };

    let epId = existingEp?.id;
    if (existingEp && epId) {
      const epChanged =
        (existingEp.season_id ?? null) !== desiredSeasonId ||
        (existingEp.title ?? "") !== desiredTitle ||
        (existingEp.description ?? "") !== desiredDesc ||
        (existingEp.duration_minutes ?? null) !== epDuration ||
        (existingEp.thumbnail_url ?? "") !== epThumb ||
        (hasMunowatchCols &&
          ((existingEp.munowatch_episode_id ?? null) !== (epExternalId || null) ||
            (existingEp.munowatch_series_code ?? "") !== epSeriesCode ||
            (existingEp.munowatch_size ?? "") !== desiredSize));
      if (epChanged) {
        const { error: epUpdErr } = await admin.from("episodes").update(epFields).eq("id", epId);
        if (epUpdErr) throw epUpdErr;
      }
    } else {
      const { data: insEp, error: epInsErr } = await admin
        .from("episodes")
        .insert(epFields)
        .select("id")
        .single();
      if (epInsErr || !insEp) {
        throw epInsErr ?? new Error(`Failed inserting episode S${ep.parsedSeason}E${ep.parsedEpisode} for ${title}`);
      }
      epId = insEp.id;
    }

    if (epId && epExternalId) {
      const existingSrc = existingSrcByEpId.get(epId);

      const hasBunny = Boolean(
        existingSrc?.bunny_video_id ||
        (existingSrc?.video_url &&
          /(?:player|iframe)\.mediadelivery\.net\//i.test(existingSrc.video_url)),
      );

      if (!hasBunny) {
        if (ep.playingurl && isSafeMunowatchMediaUrl(ep.playingurl)) {
          await seedMunowatchPlayUrlCache(epExternalId, ep.playingurl);
        }
        const videoRef = buildMunowatchVideoRef({ kind: "movie", id: epExternalId });
        const srcPayload = {
          video_url: videoRef,
          updated_at: nowIso,
          ...(hasMunowatchCols
            ? {
                munowatch_movie_id: epExternalId,
                munowatch_series_code: epSeriesCode,
              }
            : {}),
        };
        if (existingSrc) {
          const srcChanged =
            (existingSrc.video_url ?? "") !== videoRef ||
            (hasMunowatchCols &&
              ((existingSrc.munowatch_movie_id ?? null) !== epExternalId ||
                (existingSrc.munowatch_series_code ?? "") !== epSeriesCode));
          if (srcChanged) {
            const { error: srcUpdErr } = await admin
              .from("media_sources")
              .update(srcPayload)
              .eq("id", existingSrc.id);
            if (srcUpdErr) throw srcUpdErr;
          }
        } else {
          const { error: srcInsErr } = await admin
            .from("media_sources")
            .insert({ episode_id: epId, ...srcPayload });
          if (srcInsErr) throw srcInsErr;
        }
      }
      episodesSynced++;
    }
  }

  return { seriesId, newlyAdded, seasonsSynced, episodesSynced };
}

export async function syncMunowatchCatalog(
  opts: {
    triggerType?: MunowatchSyncTrigger;
    discoverViaSearch?: boolean;
    includeSeriesDetails?: boolean;
    searchQueries?: string[];
    maxMovies?: number;
    maxSeries?: number;
  } = {},
): Promise<MunowatchSyncResult> {
  if (MUNOWATCH_API_DISCONNECTED) {
    return {
      logId: "",
      status: "failed",
      triggerType: opts.triggerType ?? "manual",
      moviesSynced: 0,
      seriesSynced: 0,
      seasonsSynced: 0,
      episodesSynced: 0,
      channelsSynced: 0,
      newlyAdded: 0,
      newTitles: [],
      latestUpstreamTimestamp: null,
      errors: ["Munowatch movie API is disconnected."],
    };
  }
  if (activeMunowatchSync) return activeMunowatchSync;

  const run = (async (): Promise<MunowatchSyncResult> => {
    const triggerType: MunowatchSyncTrigger = opts.triggerType ?? "manual";
    const includeSeriesDetails = opts.includeSeriesDetails ?? true;
    const discoverViaSearch = opts.discoverViaSearch ?? triggerType === "boot";
    const maxMovies =
      typeof opts.maxMovies === "number" && Number.isFinite(opts.maxMovies) && opts.maxMovies > 0
        ? Math.floor(opts.maxMovies)
        : null;
    const maxSeries =
      typeof opts.maxSeries === "number" && Number.isFinite(opts.maxSeries) && opts.maxSeries > 0
        ? Math.floor(opts.maxSeries)
        : null;
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { invalidateCatalogCache } = await import("./cache.server");

    await ensureMunowatchBaseUrlLoaded(supabaseAdmin);
    resetBackoffIfApiKeyChanged();

    // Acquire cross-instance DB lease lock when migration is applied (Item #28)
    const lockName = "munowatch_catalog";
    const lockOwner = crypto.randomUUID();
    let dbLockAcquired = false;
    try {
      const { data: lockOk, error: lockErr } = await supabaseAdmin.rpc(
        "acquire_sync_lock" as never,
        { p_lock_name: lockName, p_owner_token: lockOwner, p_ttl_seconds: 600 } as never,
      );
      if (!lockErr) {
        if (lockOk === false) {
          return {
            logId: crypto.randomUUID(),
            status: "skipped" as MunowatchSyncResult["status"],
            triggerType,
            moviesSynced: 0,
            seriesSynced: 0,
            seasonsSynced: 0,
            episodesSynced: 0,
            channelsSynced: 0,
            newlyAdded: 0,
            newTitles: [],
            latestUpstreamTimestamp: null,
            errors: ["Another instance is currently running the Munowatch catalog sync."],
          };
        }
        dbLockAcquired = Boolean(lockOk);
      }
    } catch {
      // Fallback to in-process lock when migration isn't applied yet
    }

    try {
    // Back off automatic background/boot syncs when upstream is persistently offline or awaiting an API key
    if (
      (triggerType === "scheduled" || triggerType === "boot") &&
      Date.now() < upstreamOfflineBackoffUntilMs
    ) {
      return {
        logId: crypto.randomUUID(),
        status: "failed",
        triggerType,
        moviesSynced: 0,
        seriesSynced: 0,
        seasonsSynced: 0,
        episodesSynced: 0,
        channelsSynced: 0,
        newlyAdded: 0,
        newTitles: [],
        latestUpstreamTimestamp: null,
        errors: [
          `Munowatch upstream (${munowatchBaseUrl()}) is currently unavailable; background sync paused until ${new Date(upstreamOfflineBackoffUntilMs).toISOString()}.`,
        ],
      };
    }

    if (
      (triggerType === "scheduled" || triggerType === "boot") &&
      !isMunowatchApiKeyConfigured() &&
      !isSoftwatchBackupAvailable()
    ) {
      return {
        logId: crypto.randomUUID(),
        status: "failed",
        triggerType,
        moviesSynced: 0,
        seriesSynced: 0,
        seasonsSynced: 0,
        episodesSynced: 0,
        channelsSynced: 0,
        newlyAdded: 0,
        newTitles: [],
        latestUpstreamTimestamp: null,
        errors: [
          "MUNOWATCH_API_KEY is not configured and SoftWatch backup is unavailable; automatic background sync is paused.",
        ],
      };
    }

    const schemaSupport = await detectMunowatchSchemaSupport(supabaseAdmin);
    let logId: string = crypto.randomUUID();

    if (schemaSupport.hasLogsTable) {
      const { data: logRow } = await supabaseAdmin
        .from("munowatch_sync_logs")
        .insert({
          status: "running",
          trigger_type: triggerType,
          movies_synced: 0,
          series_synced: 0,
          seasons_synced: 0,
          episodes_synced: 0,
          channels_synced: 0,
          newly_added: 0,
          new_titles: [],
          stats_snapshot: {},
          errors: [],
        })
        .select("id")
        .single();
      if (logRow?.id) logId = logRow.id;
    }

    const errors: string[] = [];
    const newTitles: Array<{ id: string; title: string; kind: "movie" | "series"; vj: string }> =
      [];
    let moviesSynced = 0;
    let seriesSynced = 0;
    let seasonsSynced = 0;
    let episodesSynced = 0;
    let channelsSynced = 0;
    let newlyAdded = 0;
    let latestUpstreamTimestamp: string | null = null;

    try {
      // 1. Fetch /dashboard, /api/channels, and existing DB rows in parallel
      const movieSelectCols = schemaSupport.hasColumns
        ? "id, slug, title, description, release_year, vj_name, published, munowatch_id, munowatch_section, munowatch_synced_at, created_at"
        : "id, slug, title, description, release_year, vj_name, published, created_at";

      const hasExplicitSearchQueries = Boolean(opts.searchQueries && opts.searchQueries.length > 0);
      const dashboardPromise: Promise<MunowatchDashboardResponse> = fetchMunowatchDashboard()
        .then((res) => {
          consecutiveUpstreamOfflineCount = 0;
          upstreamOfflineBackoffUntilMs = 0;
          return res;
        })
        .catch((err) => {
          if (hasExplicitSearchQueries) {
            errors.push(
              `Dashboard unavailable (continuing targeted search): ${err instanceof Error ? err.message : String(err)}`,
            );
            return {};
          }
          throw err;
        });

      const [
        dashboardRes,
        channelsRes,
        existingGenresRes,
        existingCatsRes,
        existingMoviesRes,
        mwSlugMoviesRes,
        stubTitleMoviesRes,
        stubDescMoviesRes,
        stubVjMoviesRes,
        existingSeriesRes,
      ] = await Promise.all([
        dashboardPromise,
        Promise.resolve([] as MunowatchChannel[]),
        supabaseAdmin.from("genres").select("id, name, slug"),
        supabaseAdmin.from("categories").select("id, name, slug"),
        fetchAllRowsPaginated((from, to) =>
          supabaseAdmin
            .from("movies")
            .select(movieSelectCols)
            .order("created_at", { ascending: false })
            .range(from, to),
        ),
        fetchAllRowsPaginated((from, to) =>
          supabaseAdmin
            .from("movies")
            .select(movieSelectCols)
            .ilike("slug", "%-mw-%")
            .order("id", { ascending: true })
            .range(from, to),
        ),
        fetchAllRowsPaginated((from, to) =>
          supabaseAdmin
            .from("movies")
            .select(movieSelectCols)
            .eq("published", true)
            .ilike("title", "Media #%")
            .order("id", { ascending: true })
            .range(from, to),
        ),
        fetchAllRowsPaginated((from, to) =>
          supabaseAdmin
            .from("movies")
            .select(movieSelectCols)
            .eq("published", true)
            .ilike("description", "%Available for instant high-speed streaming%")
            .order("id", { ascending: true })
            .range(from, to),
        ),
        fetchAllRowsPaginated((from, to) =>
          supabaseAdmin
            .from("movies")
            .select(movieSelectCols)
            .eq("published", true)
            .in("vj_name", ["Luganda", "VJ Luganda"])
            .order("id", { ascending: true })
            .range(from, to),
        ),
        fetchAllRowsPaginated((from, to) =>
          supabaseAdmin
            .from("series")
            .select(
              schemaSupport.hasColumns
                ? "id, slug, title, release_year, munowatch_id, munowatch_series_code, munowatch_synced_at"
                : "id, slug, title, release_year",
            )
            .order("id", { ascending: true })
            .range(from, to),
        ),
      ]);

      channelsSynced = channelsRes.length;

      const collected = new Map<string, CollectedItem>();
      for (const sec of dashboardRes.sections ?? []) {
        const secName = (sec.name || sec.title || sec.category || "").trim();
        for (const item of sec.items ?? sec.movies ?? []) {
          mergeDashboardItem(collected, item, secName);
        }
      }
      for (const item of dashboardRes.movies ?? []) {
        mergeDashboardItem(collected, item, item.category_name || item.section);
      }

      // 2. Discover additional movies & series via /search
      const discoveredSeriesDetails = new Map<string, MunowatchSeriesDetail>();
      const searchTerms =
        opts.searchQueries && opts.searchQueries.length > 0
          ? opts.searchQueries
          : discoverViaSearch
            ? [
                "a",
                "e",
                "i",
                "o",
                "u",
                "the",
                "vj",
                "action",
                "love",
                "war",
                "king",
                "2024",
                "2025",
                "2026",
              ]
            : triggerType === "scheduled"
              ? [
                  ROTATING_DISCOVERY_QUERIES[
                    scheduledRunCounter++ % ROTATING_DISCOVERY_QUERIES.length
                  ]!,
                ]
              : [];

      for (const q of searchTerms) {
        try {
          const searchRes = await searchMunowatch(q, "all");
          for (const m of searchRes.movies ?? []) {
            mergeDashboardItem(collected, m, m.section || "Search Discovery");
          }
          for (const it of searchRes.items ?? []) {
            mergeDashboardItem(collected, it, it.section || "Search Discovery");
          }
          for (const sr of searchRes.series ?? []) {
            const key = sr.slug || (sr.series_code ? String(sr.series_code) : slugify(sr.title));
            if (key && !discoveredSeriesDetails.has(key)) {
              discoveredSeriesDetails.set(key, sr);
            }
          }
        } catch (err) {
          errors.push(`Search "${q}": ${err instanceof Error ? err.message : String(err)}`);
          if (
            err instanceof MunowatchApiError &&
            (err.status === 401 || err.status === 403 || err.status === 429)
          ) {
            break;
          }
        }
      }

      // Build quick lookup maps
      const genreMap = new Map<string, string>();
      for (const g of existingGenresRes.data ?? []) genreMap.set(g.slug, g.id);

      const categoryMap = new Map<string, string>();
      for (const c of existingCatsRes.data ?? []) categoryMap.set(c.slug, c.id);

      const ensureGenre = async (name: string): Promise<string | null> => {
        const clean = name.trim();
        if (!clean) return null;
        const slug = slugify(clean);
        if (genreMap.has(slug)) return genreMap.get(slug)!;
        const { data: ins } = await supabaseAdmin
          .from("genres")
          .upsert({ name: clean, slug }, { onConflict: "slug" })
          .select("id")
          .single();
        if (ins?.id) {
          genreMap.set(slug, ins.id);
          return ins.id;
        }
        return null;
      };

      const ensureCategory = async (
        name: string,
        overrideSlug?: string,
      ): Promise<string | null> => {
        const clean = name.trim();
        if (!clean) return null;
        const slug = overrideSlug || slugify(clean);
        if (categoryMap.has(slug)) return categoryMap.get(slug)!;
        const { data: ins } = await supabaseAdmin
          .from("categories")
          .upsert(
            { name: clean, slug, description: `${clean} from Munowatch` },
            { onConflict: "slug" },
          )
          .select("id")
          .single();
        if (ins?.id) {
          categoryMap.set(slug, ins.id);
          return ins.id;
        }
        return null;
      };

      // Pre-seed genres & sections
      for (const gName of new Set(GENRE_SECTIONS.values())) {
        await ensureGenre(gName);
      }
      for (const item of collected.values()) {
        for (const sec of item.sections) {
          const genreName = inferGenreFromSection(sec);
          if (genreName) await ensureGenre(genreName);
          if (sec && !sec.toLowerCase().includes("search discovery")) {
            await ensureCategory(sec);
          }
        }
      }

      type ExistingMovieRow = {
        id: string;
        slug: string;
        title: string;
        description?: string | null;
        release_year?: number | null;
        vj_name?: string | null;
        published?: boolean | null;
        munowatch_id?: string | null;
        munowatch_section?: string | null;
        munowatch_synced_at?: string | null;
      };
      const isDbRowStub = (row: ExistingMovieRow): boolean => {
        if (isMunowatchPlaceholderTitle(row.title)) return true;
        if (isMunowatchPlaceholderDescription(row.description)) return true;
        return normalizeVjName(row.vj_name).toLowerCase() === "luganda";
      };
      const existingMoviesByMunoId = new Map<string, ExistingMovieRow>();
      const existingMoviesBySlug = new Map<string, ExistingMovieRow>();
      const knownCatalogYearByTitle = new Map<string, number>();
      const currentYear = new Date().getUTCFullYear();
      const placeholderDbIdsToRepair = new Set<string>();
      const duplicateStubMovieIdsToDelete: string[] = [];
      const combinedExistingMovies = new Map<string, ExistingMovieRow>();
      for (const row of [
        ...((existingMoviesRes.data ?? []) as unknown as ExistingMovieRow[]),
        ...((mwSlugMoviesRes.data ?? []) as unknown as ExistingMovieRow[]),
        ...((stubTitleMoviesRes.data ?? []) as unknown as ExistingMovieRow[]),
        ...((stubDescMoviesRes.data ?? []) as unknown as ExistingMovieRow[]),
        ...((stubVjMoviesRes.data ?? []) as unknown as ExistingMovieRow[]),
      ]) {
        combinedExistingMovies.set(row.id, row);
      }
      for (const row of combinedExistingMovies.values()) {
        const inferredMunoId = extractMunowatchIdFromPlaceholder(row);
        const rowIsStub = isDbRowStub(row);
        if (
          typeof row.release_year === "number" &&
          isValidMunowatchReleaseYear(row.release_year, currentYear + 1) &&
          row.release_year < currentYear &&
          !rowIsStub
        ) {
          const normKey = normalizeTitleForYearMatch(row.title);
          if (normKey && (!knownCatalogYearByTitle.has(normKey) || !inferredMunoId)) {
            knownCatalogYearByTitle.set(normKey, row.release_year);
          }
        }
        if (inferredMunoId) {
          const prev = existingMoviesByMunoId.get(inferredMunoId);
          if (!prev) {
            existingMoviesByMunoId.set(inferredMunoId, row);
          } else {
            const prevIsStub = isDbRowStub(prev);
            if (prevIsStub && !rowIsStub) {
              duplicateStubMovieIdsToDelete.push(prev.id);
              existingMoviesByMunoId.set(inferredMunoId, row);
            } else if (!prevIsStub && rowIsStub) {
              duplicateStubMovieIdsToDelete.push(row.id);
            }
          }
        }
        existingMoviesBySlug.set(row.slug, row);

        // Automatically queue any published legacy stub rows (e.g. "Media #1990" / proxy placeholder text)
        // for full real-metadata & playable-video repair via GET /movie/:id.
        // Never re-queue already-unpublished dead stubs or cached unavailable IDs.
        if (
          inferredMunoId &&
          row.published !== false &&
          rowIsStub &&
          !isMunowatchMovieUnavailable(inferredMunoId) &&
          !duplicateStubMovieIdsToDelete.includes(row.id)
        ) {
          placeholderDbIdsToRepair.add(inferredMunoId);
          if (!collected.has(inferredMunoId)) {
            const sections = new Set<string>();
            if (row.munowatch_section) sections.add(row.munowatch_section);
            collected.set(inferredMunoId, {
              id: inferredMunoId,
              title: row.title,
              image: "",
              vjName: "",
              quality: "",
              durationMinutes: 0,
              isSeries: false,
              seriesCode: null,
              sections,
              description: "",
              size: "",
              timestamp: null,
              playingUrl: "",
              releaseYear:
                typeof row.release_year === "number" && row.release_year < currentYear
                  ? row.release_year
                  : null,
            });
          }
        }
      }

      type ExistingSeriesRow = {
        id: string;
        slug: string;
        title: string;
        release_year?: number | null;
        munowatch_id?: string | null;
        munowatch_series_code?: string | null;
      };
      const existingSeriesByMunoId = new Map<string, ExistingSeriesRow>();
      const existingSeriesBySlug = new Map<string, ExistingSeriesRow>();
      for (const row of (existingSeriesRes.data ?? []) as unknown as ExistingSeriesRow[]) {
        if (row.munowatch_id) existingSeriesByMunoId.set(String(row.munowatch_id), row);
        if (row.munowatch_series_code)
          existingSeriesByMunoId.set(String(row.munowatch_series_code), row);
        existingSeriesBySlug.set(row.slug, row);
        if (
          typeof row.release_year === "number" &&
          isValidMunowatchReleaseYear(row.release_year, currentYear + 1) &&
          row.release_year < currentYear
        ) {
          const normKey = normalizeTitleForYearMatch(row.title);
          if (normKey && (!knownCatalogYearByTitle.has(normKey) || !row.munowatch_id)) {
            knownCatalogYearByTitle.set(normKey, row.release_year);
          }
        }
      }

      const allItems = Array.from(collected.values());
      const initialMovieItems = allItems.filter((it) => !it.isSeries);
      const seriesSeedItems = allItems.filter((it) => it.isSeries);

      // 3. Enrich ONLY stub/incomplete movies via GET /movie/:id (never hammer upstream for
      //    already-healthy synced DB rows, cached dead IDs, or complete search/dashboard payloads).
      const itemsNeedingDetail = initialMovieItems.filter((it) => {
        if (isMunowatchMovieUnavailable(it.id)) return false;
        const existing = existingMoviesByMunoId.get(it.id);
        if (existing) {
          // Skip previously unpublished dead stub rows unless upstream now sends real data
          if (
            existing.published === false &&
            isDbRowStub(existing) &&
            isMunowatchPlaceholderTitle(it.title) &&
            !isSafeMunowatchMediaUrl(it.playingUrl)
          ) {
            return false;
          }
          // Already synced and healthy in DB — no need to re-fetch /movie/:id
          if (existing.published !== false && !isDbRowStub(existing)) {
            return false;
          }
        }
        return (
          placeholderDbIdsToRepair.has(it.id) ||
          isMunowatchPlaceholderTitle(it.title) ||
          isMunowatchPlaceholderDescription(it.description) ||
          !isSafeMunowatchMediaUrl(it.playingUrl)
        );
      });

      const detailById = new Map<string, MunowatchMovieDetail>();
      const detailFailedIds = new Set<string>();
      let consecutiveNetworkFailures = 0;
      let upstreamCircuitTripped = false;

      await runPool(itemsNeedingDetail, 3, async (it) => {
        if (upstreamCircuitTripped || isMunowatchMovieUnavailable(it.id)) {
          detailFailedIds.add(it.id);
          return;
        }
        try {
          const detail = await fetchMunowatchMovie(it.id, {
            retries: 0,
            suppressErrorLog: true,
          });
          // Validate upstream response ID matches requested ID so out-of-order/misrouted responses
          // can NEVER overwrite the wrong movie record.
          const returnedId = detail?.id !== undefined && detail?.id !== null ? String(detail.id).trim() : "";
          if (returnedId && returnedId !== String(it.id).trim()) {
            detailFailedIds.add(it.id);
            errors.push(`Movie detail ID mismatch: requested ${it.id}, received ${returnedId}`);
            return;
          }
          consecutiveNetworkFailures = 0;
          detailById.set(it.id, detail);
          if (
            detail.timestamp &&
            (!latestUpstreamTimestamp || detail.timestamp > latestUpstreamTimestamp)
          ) {
            latestUpstreamTimestamp = detail.timestamp;
          }
        } catch (err) {
          detailFailedIds.add(it.id);
          if (err instanceof MunowatchApiError && err.status === 0) {
            consecutiveNetworkFailures++;
            if (consecutiveNetworkFailures >= 8) {
              upstreamCircuitTripped = true;
            }
          } else {
            consecutiveNetworkFailures = 0;
          }
        }
      });

      // Reclassify any stub items that `/movie/:id` revealed are actually SERIES (dashboard stubs default is_series=false)
      const movieItems: CollectedItem[] = [];
      const reclassifiedSeriesMovieStubIds: string[] = [];
      for (const it of initialMovieItems) {
        const detail = detailById.get(it.id);
        if (detail && isSeriesItem(detail)) {
          const realSeriesTitle = (detail.series_title || detail.title || it.title).trim();
          const realVj = normalizeVjName(detail.vj) || it.vjName;
          const realImg = sanitizeMunowatchImageUrl(detail.image) || it.image;
          const realDesc = isMunowatchPlaceholderDescription(detail.description)
            ? it.description
            : (detail.description?.trim() ?? it.description);
          seriesSeedItems.push({
            ...it,
            title: realSeriesTitle,
            isSeries: true,
            seriesCode: detail.series_code ? String(detail.series_code).trim() : it.seriesCode,
            vjName: isMunowatchPlaceholderVj(realVj) ? "" : realVj,
            image: realImg,
            description: realDesc,
          });
          const staleMovieRow = existingMoviesByMunoId.get(it.id);
          if (staleMovieRow && isMunowatchPlaceholderTitle(staleMovieRow.title)) {
            reclassifiedSeriesMovieStubIds.push(staleMovieRow.id);
          }
        } else {
          movieItems.push(it);
        }
      }

      // 4. Upsert all verified movies + genres + categories + media_sources (never import poster-only stubs)
      const nowIso = new Date().toISOString();
      const boundedMovieItems = maxMovies ? movieItems.slice(0, maxMovies) : movieItems;
      await runPool(boundedMovieItems, 6, async (it) => {
        try {
          const detail = detailById.get(it.id);
          const candidateTitle = (
            (!isMunowatchPlaceholderTitle(detail?.title) ? detail?.title : undefined) ||
            (!isMunowatchPlaceholderTitle(it.title) ? it.title : undefined) ||
            ""
          ).trim();

          const existing =
            existingMoviesByMunoId.get(it.id) ??
            (candidateTitle
              ? existingMoviesBySlug.get(`${slugify(candidateTitle)}-mw-${it.id}`)
              : undefined);

          // Verify real title AND real playable video URL before importing/updating
          let verifiedPlayUrl = extractDirectMunowatchPlayUrl(detail, it.playingUrl);

          // If this movie is already published & healthy in DB and we intentionally skipped
          // re-fetching /movie/:id because /dashboard only returned a stub card, preserve it
          // without triggering redundant /movie/:id/play network probes.
          if (
            !verifiedPlayUrl &&
            existing &&
            existing.published !== false &&
            !isDbRowStub(existing) &&
            !detail
          ) {
            return;
          }

          if (
            !verifiedPlayUrl &&
            candidateTitle &&
            !detailFailedIds.has(it.id) &&
            !isMunowatchMovieUnavailable(it.id)
          ) {
            verifiedPlayUrl = await resolveMunowatchPlayUrl(it.id).catch(() => null);
          }

          if (isMunowatchPlaceholderTitle(candidateTitle) || !verifiedPlayUrl) {
            // Never insert a poster-only stub; unpublish any legacy placeholder row that cannot resolve real media
            if (existing && existing.published !== false && isMunowatchPlaceholderTitle(existing.title)) {
              await supabaseAdmin
                .from("movies")
                .update({ published: false, updated_at: nowIso })
                .eq("id", existing.id);
            }
            return;
          }

          await seedMunowatchPlayUrlCache(it.id, verifiedPlayUrl);

          const title = candidateTitle;
          const rawVj = normalizeVjName(detail?.vj) || it.vjName;
          const vjName = isMunowatchPlaceholderVj(rawVj) ? "" : rawVj;
          const poster = sanitizeMunowatchImageUrl(detail?.image) || it.image;
          const durationMinutes =
            parseMunowatchDurationMinutes(detail?.duration) ||
            parseMunowatchDurationMinutes(detail?.ldur) ||
            it.durationMinutes ||
            90;
          const sectionList = [...it.sections];
          const primarySection =
            sectionList[0] || detail?.category_name?.trim() || detail?.section?.trim() || "";
          const qualities = parseMunowatchQualities(detail?.quality || it.quality);
          const isFeatured =
            sectionList.some((s) =>
              /latest on munowatch|most liked|favourites|trending/i.test(s),
            ) && moviesSynced < 8;

          const cleanDetailDesc = isMunowatchPlaceholderDescription(detail?.description)
            ? ""
            : (detail?.description?.trim() ?? "");
          const cleanItemDesc = isMunowatchPlaceholderDescription(it.description)
            ? ""
            : it.description;

          const desiredSlug = `${slugify(title)}-mw-${it.id}`;
          const shouldRepairSlug =
            Boolean(existing) &&
            /^media-\d+-mw-\d+$/i.test(existing!.slug) &&
            desiredSlug !== existing!.slug &&
            !existingMoviesBySlug.has(desiredSlug);

          const resolvedReleaseYear = await resolveMunowatchReleaseYear({
            title,
            kind: "movie",
            explicitSources: [
              detail,
              it.releaseYear ? { release_year: it.releaseYear } : null,
            ],
            playingUrl: detail?.playingurl || it.playingUrl || verifiedPlayUrl,
            existingReleaseYear: existing?.release_year ?? null,
            knownCatalogYearByTitle,
            currentYear,
          });

          const moviePayload = {
            title,
            ...(shouldRepairSlug ? { slug: desiredSlug } : {}),
            description:
              cleanDetailDesc ||
              cleanItemDesc ||
              `${title}${vjName ? ` translated by VJ ${vjName}` : ""}.`,
            release_year: resolvedReleaseYear,
            duration_minutes: durationMinutes,
            rating: sectionList.some((s) => /most liked|favourites/i.test(s)) ? 8.2 : 7.4,
            vj_name: vjName,
            ...(poster ? { poster_url: poster, backdrop_url: poster } : {}),
            qualities,
            is_featured: isFeatured,
            updated_at: nowIso,
            ...(schemaSupport.hasColumns
              ? {
                  munowatch_id: it.id,
                  munowatch_series_code: detail?.series_code
                    ? String(detail.series_code)
                    : it.seriesCode,
                  munowatch_section: primarySection,
                  munowatch_quality: detail?.quality?.trim() || it.quality || "HD",
                  munowatch_size: detail?.size?.trim() || it.size || "",
                  munowatch_synced_at: nowIso,
                }
              : {}),
          };

          let movieId = existing?.id;
          if (movieId) {
            const { error: updErr } = await supabaseAdmin
              .from("movies")
              .update(moviePayload)
              .eq("id", movieId);
            if (updErr && shouldRepairSlug) {
              // Retry without slug change if another row already holds the desired slug
              const { slug: _ignoredSlug, ...withoutSlug } = moviePayload as typeof moviePayload & {
                slug?: string;
              };
              const { error: retryUpdErr } = await supabaseAdmin
                .from("movies")
                .update(withoutSlug)
                .eq("id", movieId);
              if (retryUpdErr) throw retryUpdErr;
            } else if (updErr) {
              throw updErr;
            } else if (shouldRepairSlug) {
              existingMoviesBySlug.set(desiredSlug, { ...existing!, slug: desiredSlug, title });
            }
          } else {
            const { data: ins, error: insErr } = await supabaseAdmin
              .from("movies")
              .insert({
                ...moviePayload,
                published: true,
                poster_url: poster,
                backdrop_url: poster,
                slug: desiredSlug,
                view_count: 0,
              })
              .select("id, slug")
              .single();
            if (insErr || !ins) throw insErr ?? new Error(`Failed inserting movie ${title}`);
            movieId = ins.id;
            existingMoviesBySlug.set(ins.slug, { id: ins.id, slug: ins.slug, title });
            newlyAdded++;
            if (newTitles.length < 30) {
              newTitles.push({ id: movieId, title, kind: "movie", vj: vjName });
            }
          }

          // Link genres inferred from Munowatch sections
          const genreIds: string[] = [];
          for (const sec of sectionList) {
            const gName = inferGenreFromSection(sec);
            if (gName) {
              const gid = genreMap.get(slugify(gName));
              if (gid && !genreIds.includes(gid)) genreIds.push(gid);
            }
          }
          if (genreIds.length > 0) {
            await supabaseAdmin.from("movie_genres").delete().eq("movie_id", movieId);
            await supabaseAdmin
              .from("movie_genres")
              .insert(genreIds.map((genre_id) => ({ movie_id: movieId!, genre_id })));
          }

          // Link Munowatch section categories + homepage trending category
          const catIds: string[] = [];
          for (const sec of sectionList) {
            if (sec.toLowerCase().includes("search discovery")) continue;
            const cid = categoryMap.get(slugify(sec));
            if (cid && !catIds.includes(cid)) catIds.push(cid);
            if (/latest on munowatch|most liked|latest uploads/i.test(sec)) {
              const trendingCid = categoryMap.get("trending");
              if (trendingCid && !catIds.includes(trendingCid)) catIds.push(trendingCid);
            }
          }
          if (catIds.length > 0) {
            await supabaseAdmin.from("movie_categories").delete().eq("movie_id", movieId);
            await supabaseAdmin
              .from("movie_categories")
              .insert(catIds.map((category_id) => ({ movie_id: movieId!, category_id })));
          }

          // Link media_source cleanly (never overwrite Bunny Stream sources)
          const { data: existingSrc } = await supabaseAdmin
            .from("media_sources")
            .select("id, bunny_video_id, video_url")
            .eq("movie_id", movieId)
            .maybeSingle();

          const hasBunny = Boolean(
            existingSrc?.bunny_video_id ||
            (existingSrc?.video_url &&
              /(?:player|iframe)\.mediadelivery\.net\/(?:embed|play)\//i.test(
                existingSrc.video_url,
              )),
          );
          if (!hasBunny) {
            const srcPayload = {
              video_url: buildMunowatchVideoRef({ kind: "movie", id: it.id }),
              updated_at: nowIso,
              ...(schemaSupport.hasColumns
                ? {
                    munowatch_movie_id: it.id,
                    munowatch_series_code: detail?.series_code
                      ? String(detail.series_code)
                      : it.seriesCode,
                  }
                : {}),
            };
            if (existingSrc) {
              await supabaseAdmin.from("media_sources").update(srcPayload).eq("id", existingSrc.id);
            } else {
              await supabaseAdmin
                .from("media_sources")
                .insert({ movie_id: movieId, ...srcPayload });
            }
          }

          moviesSynced++;
        } catch (err) {
          errors.push(
            `Movie ${it.title} (${it.id}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });

      // Clean up legacy bogus movie stub rows that turned out to be series or duplicates of real rows
      const staleMovieIdsToDelete = [
        ...new Set([...reclassifiedSeriesMovieStubIds, ...duplicateStubMovieIdsToDelete]),
      ];
      if (staleMovieIdsToDelete.length > 0) {
        for (let i = 0; i < staleMovieIdsToDelete.length; i += 100) {
          await supabaseAdmin
            .from("movies")
            .delete()
            .in("id", staleMovieIdsToDelete.slice(i, i + 100));
        }
      }

      // 5. Upsert discovered series from /search & SoftWatch full index, then resolve remaining dashboard seeds
      const hydratedSeriesCodes = new Set<string>();
      if (includeSeriesDetails && isSoftwatchBackupPrimaryMode() && isSoftwatchBackupAvailable()) {
        const { getSoftwatchBackupAllSeriesDetails } = await import("./softwatch-backup.server");
        const backupSeries = await getSoftwatchBackupAllSeriesDetails(isSafeMunowatchMediaUrl).catch(
          () => [] as MunowatchSeriesDetail[],
        );
        for (const sr of backupSeries) {
          const code = sr.series_code ? String(sr.series_code).trim() : "";
          const key = code || sr.slug || slugify(sr.title);
          if (!key) continue;
          const prev = discoveredSeriesDetails.get(key);
          const prevEps = prev?.episodes?.length ?? 0;
          const nextEps = sr.episodes?.length ?? 0;
          if (!prev || nextEps > prevEps) {
            discoveredSeriesDetails.set(key, sr);
          }
          if (code) hydratedSeriesCodes.add(code);
        }
      }

      const allDiscoveredSeries = [...discoveredSeriesDetails.values()];
      const boundedDiscoveredSeries = maxSeries
        ? allDiscoveredSeries.slice(0, maxSeries)
        : allDiscoveredSeries;
      await runPool(boundedDiscoveredSeries, 6, async (sr) => {
        try {
          const res = await upsertSeriesFromDetail({
            admin: supabaseAdmin,
            hasMunowatchCols: schemaSupport.hasColumns,
            detail: sr,
            existingSeriesByMunoId,
            existingSeriesBySlug,
            knownCatalogYearByTitle,
          });
          if (!res.seriesId) return;
          seriesSynced++;
          seasonsSynced += res.seasonsSynced;
          episodesSynced += res.episodesSynced;
          if (res.newlyAdded) {
            newlyAdded++;
            if (newTitles.length < 30) {
              newTitles.push({
                id: res.seriesId,
                title: sr.base_name || sr.title,
                kind: "series",
                vj: normalizeVjName(sr.vj),
              });
            }
          }
        } catch (err) {
          errors.push(`Series ${sr.title}: ${err instanceof Error ? err.message : String(err)}`);
        }
      });

      if (includeSeriesDetails && seriesSeedItems.length > 0) {
        // Deduplicate by seriesCode or slugified title and skip any series already hydrated above
        const dedupedSeriesSeeds: CollectedItem[] = [];
        const seenSeriesKeys = new Set<string>(hydratedSeriesCodes);
        for (const seed of seriesSeedItems) {
          const key = seed.seriesCode || slugify(seed.title) || seed.id;
          if (seenSeriesKeys.has(key) || seenSeriesKeys.has(seed.id)) continue;
          seenSeriesKeys.add(key);
          dedupedSeriesSeeds.push(seed);
        }

        const seriesSeedLimit = maxSeries ? Math.min(60, maxSeries) : 60;
        const seriesToFetch = dedupedSeriesSeeds.slice(0, seriesSeedLimit);
        await runPool(seriesToFetch, 4, async (seed) => {
          try {
            // Always try seed episode/movie ID first, then slugified real title (never raw series_code first)
            let detail = await fetchMunowatchSeries(seed.id).catch(() => null);
            if (
              (!detail ||
                ((detail.episodes?.length ?? 0) === 0 && (detail.seasons?.length ?? 0) === 0)) &&
              !isMunowatchPlaceholderTitle(seed.title)
            ) {
              detail = await fetchMunowatchSeries(slugify(seed.title)).catch(() => detail);
            }

            if (detail && ((detail.episodes?.length ?? 0) > 0 || (detail.seasons?.length ?? 0) > 0)) {
              const res = await upsertSeriesFromDetail({
                admin: supabaseAdmin,
                hasMunowatchCols: schemaSupport.hasColumns,
                detail,
                fallbackItem: seed,
                existingSeriesByMunoId,
                existingSeriesBySlug,
                knownCatalogYearByTitle,
              });
              if (!res.seriesId) return;
              seriesSynced++;
              seasonsSynced += res.seasonsSynced;
              episodesSynced += res.episodesSynced;
              if (res.newlyAdded) {
                newlyAdded++;
                if (newTitles.length < 30) {
                  newTitles.push({
                    id: res.seriesId,
                    title: detail.base_name || detail.title || seed.title,
                    kind: "series",
                    vj: normalizeVjName(detail.vj || seed.vjName),
                  });
                }
              }
            }
          } catch (err) {
            errors.push(
              `Series seed ${seed.title} (${seed.id}): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        });
      }

      if (moviesSynced + seriesSynced + episodesSynced > 0) {
        invalidateCatalogCache();
      }

      const status: MunowatchSyncResult["status"] =
        errors.length === 0
          ? "success"
          : moviesSynced + seriesSynced + channelsSynced > 0
            ? "partial"
            : "failed";
      const finishedAt = new Date().toISOString();
      munowatchLastSyncAt = finishedAt;
      munowatchLastSyncStatus = status;

      if (schemaSupport.hasLogsTable) {
        await supabaseAdmin
          .from("munowatch_sync_logs")
          .update({
            finished_at: finishedAt,
            status,
            movies_synced: moviesSynced,
            series_synced: seriesSynced,
            seasons_synced: seasonsSynced,
            episodes_synced: episodesSynced,
            channels_synced: channelsSynced,
            newly_added: newlyAdded,
            new_titles: newTitles,
            stats_snapshot: {
              dashboardUnique: dashboardRes.unique_movies ?? collected.size,
              sectionsCount: (dashboardRes.sections ?? []).length,
              latestUpstreamTimestamp,
            },
            errors: errors.slice(0, 40),
            last_error: errors[0] ?? null,
          })
          .eq("id", logId);
      }

      return {
        logId,
        status,
        triggerType,
        moviesSynced,
        seriesSynced,
        seasonsSynced,
        episodesSynced,
        channelsSynced,
        newlyAdded,
        newTitles,
        latestUpstreamTimestamp,
        errors,
      };
    } catch (fatalErr) {
      const msg = scrubMunowatchSecrets(
        fatalErr instanceof Error ? fatalErr.message : String(fatalErr),
      );
      if (
        fatalErr instanceof MunowatchApiError &&
        (fatalErr.status === 401 ||
          fatalErr.status === 404 ||
          fatalErr.status === 429 ||
          fatalErr.status === 502)
      ) {
        consecutiveUpstreamOfflineCount = Math.min(4, consecutiveUpstreamOfflineCount + 1);
        const backoffMs =
          fatalErr.status === 401 || fatalErr.status === 429
            ? Math.min(30 * 60_000, 5 * 60_000 * consecutiveUpstreamOfflineCount)
            : Math.min(4 * 60 * 60_000, 60 * 60_000 * consecutiveUpstreamOfflineCount);
        upstreamOfflineBackoffUntilMs = Date.now() + backoffMs;
      }
      errors.push(msg);
      const finishedAt = new Date().toISOString();
      munowatchLastSyncAt = finishedAt;
      munowatchLastSyncStatus = "failed";

      if (schemaSupport.hasLogsTable) {
        await supabaseAdmin
          .from("munowatch_sync_logs")
          .update({
            finished_at: finishedAt,
            status: "failed",
            movies_synced: moviesSynced,
            series_synced: seriesSynced,
            seasons_synced: seasonsSynced,
            episodes_synced: episodesSynced,
            channels_synced: channelsSynced,
            newly_added: newlyAdded,
            new_titles: newTitles,
            errors: errors.slice(0, 40).map((e) => scrubMunowatchSecrets(e)),
            last_error: msg,
          })
          .eq("id", logId);
      }

      return {
        logId,
        status: "failed",
        triggerType,
        moviesSynced,
        seriesSynced,
        seasonsSynced,
        episodesSynced,
        channelsSynced,
        newlyAdded,
        newTitles,
        latestUpstreamTimestamp,
        errors,
      };
    }
    } finally {
      if (dbLockAcquired) {
        try {
          await supabaseAdmin.rpc(
            "release_sync_lock" as never,
            { p_lock_name: lockName, p_owner_token: lockOwner } as never,
          );
        } catch {
          // TTL will reclaim lock if release fails
        }
      }
    }
  })().finally(() => {
    activeMunowatchSync = null;
  });

  activeMunowatchSync = run;
  return run;
}

export async function importSingleMunowatchSeries(codeOrSlug: string): Promise<{
  ok: boolean;
  seriesId?: string;
  episodesSynced: number;
  error?: string;
}> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { invalidateCatalogCache } = await import("./cache.server");
    await ensureMunowatchBaseUrlLoaded(supabaseAdmin);
    const schemaSupport = await detectMunowatchSchemaSupport(supabaseAdmin);
    const detail = await fetchMunowatchSeries(codeOrSlug);
    const existingSeriesRes = await fetchAllRowsPaginated((from, to) =>
      supabaseAdmin
        .from("series")
        .select(
          schemaSupport.hasColumns
            ? "id, slug, title, release_year, munowatch_id, munowatch_series_code"
            : "id, slug, title, release_year",
        )
        .order("id", { ascending: true })
        .range(from, to),
    );

    const existingByMuno = new Map<
      string,
      { id: string; slug: string; munowatch_id?: string | null; release_year?: number | null }
    >();
    const existingBySlug = new Map<
      string,
      { id: string; slug: string; release_year?: number | null }
    >();
    const knownCatalogYearByTitle = new Map<string, number>();
    const currentYear = new Date().getUTCFullYear();
    for (const row of (existingSeriesRes.data ?? []) as unknown as Array<{
      id: string;
      slug: string;
      title?: string | null;
      release_year?: number | null;
      munowatch_id?: string | null;
      munowatch_series_code?: string | null;
    }>) {
      if (row.munowatch_id) existingByMuno.set(row.munowatch_id, row);
      if (row.munowatch_series_code) existingByMuno.set(row.munowatch_series_code, row);
      existingBySlug.set(row.slug, row);
      if (
        row.title &&
        typeof row.release_year === "number" &&
        isValidMunowatchReleaseYear(row.release_year, currentYear + 1) &&
        row.release_year < currentYear
      ) {
        const normKey = normalizeTitleForYearMatch(row.title);
        if (normKey && (!knownCatalogYearByTitle.has(normKey) || !row.munowatch_id)) {
          knownCatalogYearByTitle.set(normKey, row.release_year);
        }
      }
    }

    const res = await upsertSeriesFromDetail({
      admin: supabaseAdmin,
      hasMunowatchCols: schemaSupport.hasColumns,
      detail,
      existingSeriesByMunoId: existingByMuno,
      existingSeriesBySlug: existingBySlug,
      knownCatalogYearByTitle,
    });
    invalidateCatalogCache();
    return { ok: true, seriesId: res.seriesId, episodesSynced: res.episodesSynced };
  } catch (err) {
    return {
      ok: false,
      episodesSynced: 0,
      error: err instanceof Error ? err.message : "Failed importing series",
    };
  }
}

export type MunowatchYearBackfillResult = {
  moviesChecked: number;
  moviesUpdated: number;
  seriesChecked: number;
  seriesUpdated: number;
  seasonsUpdated: number;
  remainingCandidates: number;
};

const YEAR_REPAIR_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const checkedYearRepairMovieIds = new Map<string, number>();
const checkedYearRepairSeriesIds = new Map<string, number>();
let activeYearBackfill: Promise<MunowatchYearBackfillResult> | null = null;

async function fetchTableRowsPaginated<T>(
  admin: SupabaseClient<Database>,
  table: "movies" | "series",
  selectCols: string,
): Promise<T[]> {
  const out: T[] = [];
  let from = 0;
  const pageSize = 1000;
  while (true) {
    const { data, error } = await admin
      .from(table)
      .select(selectCols)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error || !data || data.length === 0) break;
    out.push(...(data as unknown as T[]));
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return out;
}

/**
 * Repairs Munowatch movies and series whose `release_year` was previously defaulted to the
 * current year (`2026`), matching them against already-imported catalog rows (e.g. YoCinema),
 * title/filename year hints, and authoritative title metadata.
 */
export async function backfillMunowatchReleaseYears(
  opts: {
    limit?: number;
    onlyDefaultYear?: boolean;
    forceRecheck?: boolean;
    admin?: SupabaseClient<Database>;
  } = {},
): Promise<MunowatchYearBackfillResult> {
  if (activeYearBackfill && !opts.admin) return activeYearBackfill;

  const task = (async (): Promise<MunowatchYearBackfillResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { invalidateCatalogCache } = await import("./cache.server");
    const db = opts.admin ?? supabaseAdmin;
    const schemaSupport = await detectMunowatchSchemaSupport(db);
    const currentYear = new Date().getUTCFullYear();
    const limit = Math.max(1, Math.min(opts.limit ?? 300, 5000));
    const onlyDefaultYear = opts.onlyDefaultYear ?? true;
    const forceRecheck = opts.forceRecheck ?? false;
    const now = Date.now();

    type MovieRow = {
      id: string;
      slug: string;
      title: string;
      release_year: number | null;
      published?: boolean | null;
      munowatch_id?: string | null;
    };
    type SeriesRow = {
      id: string;
      slug: string;
      title: string;
      release_year: number | null;
      published?: boolean | null;
      munowatch_id?: string | null;
    };

    const [allMovies, allSeries] = await Promise.all([
      fetchTableRowsPaginated<MovieRow>(
        db,
        "movies",
        schemaSupport.hasColumns
          ? "id, slug, title, release_year, published, munowatch_id"
          : "id, slug, title, release_year, published",
      ),
      fetchTableRowsPaginated<SeriesRow>(
        db,
        "series",
        schemaSupport.hasColumns
          ? "id, slug, title, release_year, published, munowatch_id"
          : "id, slug, title, release_year, published",
      ),
    ]);

    const isMunowatchRow = (row: { slug: string; munowatch_id?: string | null }) =>
      Boolean(row.munowatch_id) || /-mw-/i.test(row.slug);

    // Build cross-reference map from non-Munowatch (e.g. YoCinema / manual) and curated titles
    const knownCatalogYearByTitle = new Map<string, number>();
    for (const row of [...allMovies, ...allSeries]) {
      if (
        typeof row.release_year === "number" &&
        isValidMunowatchReleaseYear(row.release_year, currentYear + 1) &&
        row.release_year < currentYear &&
        !isMunowatchPlaceholderTitle(row.title)
      ) {
        const key = normalizeTitleForYearMatch(row.title);
        if (key && (!knownCatalogYearByTitle.has(key) || !isMunowatchRow(row))) {
          knownCatalogYearByTitle.set(key, row.release_year);
        }
      }
    }

    const needsRepair = (
      row: { id: string; slug: string; title: string; release_year: number | null; published?: boolean | null; munowatch_id?: string | null },
      checkedMap: Map<string, number>,
    ): boolean => {
      if (row.published === false) return false;
      if (!isMunowatchRow(row)) return false;
      if (isMunowatchPlaceholderTitle(row.title)) return false;
      if (onlyDefaultYear) {
        const y = row.release_year;
        const isDefaultOrInvalid =
          typeof y !== "number" || !isValidMunowatchReleaseYear(y, currentYear + 1) || y >= currentYear;
        if (!isDefaultOrInvalid) return false;
      }
      if (!forceRecheck) {
        const checkedAt = checkedMap.get(row.id);
        if (checkedAt && now - checkedAt < YEAR_REPAIR_CACHE_TTL_MS) return false;
      }
      return true;
    };

    const movieCandidates = allMovies.filter((m) => needsRepair(m, checkedYearRepairMovieIds));
    const seriesCandidates = allSeries.filter((s) => needsRepair(s, checkedYearRepairSeriesIds));

    const moviesBatch = movieCandidates.slice(0, limit);
    const remainingBudget = Math.max(0, limit - moviesBatch.length);
    const seriesBatch = seriesCandidates.slice(0, remainingBudget);

    let moviesUpdated = 0;
    let seriesUpdated = 0;
    let seasonsUpdated = 0;
    const nowIso = new Date().toISOString();

    await runPool(moviesBatch, 10, async (row) => {
      const resolved = await resolveMunowatchReleaseYear({
        title: row.title,
        kind: "movie",
        existingReleaseYear: onlyDefaultYear ? null : row.release_year,
        knownCatalogYearByTitle,
        currentYear,
      });
      checkedYearRepairMovieIds.set(row.id, Date.now());
      if (resolved !== row.release_year && isValidMunowatchReleaseYear(resolved, currentYear + 1)) {
        const { error } = await db
          .from("movies")
          .update({ release_year: resolved, updated_at: nowIso })
          .eq("id", row.id);
        if (!error) moviesUpdated++;
      }
    });

    await runPool(seriesBatch, 8, async (row) => {
      const resolved = await resolveMunowatchReleaseYear({
        title: row.title,
        kind: "series",
        existingReleaseYear: onlyDefaultYear ? null : row.release_year,
        knownCatalogYearByTitle,
        currentYear,
      });
      checkedYearRepairSeriesIds.set(row.id, Date.now());
      if (resolved !== row.release_year && isValidMunowatchReleaseYear(resolved, currentYear + 1)) {
        const { error } = await db
          .from("series")
          .update({ release_year: resolved, updated_at: nowIso })
          .eq("id", row.id);
        if (!error) {
          seriesUpdated++;
          const { data: updatedSeasons } = await db
            .from("seasons")
            .update({ release_year: resolved, updated_at: nowIso })
            .eq("series_id", row.id)
            .gte("release_year", currentYear)
            .select("id");
          seasonsUpdated += updatedSeasons?.length ?? 0;
        }
      }
    });

    if (moviesUpdated + seriesUpdated > 0) {
      invalidateCatalogCache();
    }

    const remainingCandidates =
      Math.max(0, movieCandidates.length - moviesBatch.length) +
      Math.max(0, seriesCandidates.length - seriesBatch.length);

    return {
      moviesChecked: moviesBatch.length,
      moviesUpdated,
      seriesChecked: seriesBatch.length,
      seriesUpdated,
      seasonsUpdated,
      remainingCandidates,
    };
  })().finally(() => {
    if (!opts.admin) activeYearBackfill = null;
  });

  if (!opts.admin) activeYearBackfill = task;
  return task;
}

export async function getMunowatchAnalytics(): Promise<MunowatchAnalytics> {
  const bypassCache = typeof process !== "undefined" && Boolean(process.env["VITEST"]);
  if (bypassCache) {
    return computeMunowatchAnalytics();
  }
  const { catalogCache } = await import("./cache.server");
  return catalogCache.getOrLoad("munowatch:analytics:v1", () => computeMunowatchAnalytics(), {
    ttlMs: 60_000,
    staleTtlMs: 300_000,
  });
}

async function computeMunowatchAnalytics(): Promise<MunowatchAnalytics> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  await ensureMunowatchBaseUrlLoaded(supabaseAdmin);
  const todayDate = new Date().toISOString().slice(0, 10);
  const intervalMinutes = getMunowatchSyncIntervalMinutes();
  const schemaSupport = await detectMunowatchSchemaSupport(supabaseAdmin);

  const [
    moviesRes,
    seriesRes,
    episodesRes,
    moviesCountRes,
    seriesCountRes,
    episodesCountRes,
    mwMoviesCountRes,
    mwSeriesCountRes,
    mwEpisodesCountRes,
    catsRes,
    channelsRes,
    logsRes,
  ] = await Promise.all([
    fetchAllRowsPaginated((from, to) =>
      supabaseAdmin
        .from("movies")
        .select(
          schemaSupport.hasColumns
            ? "id, slug, title, vj_name, poster_url, created_at, updated_at, munowatch_id, munowatch_section, munowatch_size, munowatch_synced_at"
            : "id, slug, title, vj_name, poster_url, created_at, updated_at",
        )
        .eq("published", true)
        .order("created_at", { ascending: false })
        .range(from, to),
    ),
    fetchAllRowsPaginated((from, to) =>
      supabaseAdmin
        .from("series")
        .select(
          schemaSupport.hasColumns
            ? "id, slug, title, vj_name, poster_url, created_at, updated_at, munowatch_id, munowatch_synced_at"
            : "id, slug, title, vj_name, poster_url, created_at, updated_at",
        )
        .eq("published", true)
        .order("created_at", { ascending: false })
        .range(from, to),
    ),
    fetchAllRowsPaginated((from, to) =>
      supabaseAdmin
        .from("episodes")
        .select(
          schemaSupport.hasColumns
            ? "id, created_at, updated_at, munowatch_episode_id, munowatch_size"
            : "id, created_at, updated_at",
        )
        .order("id", { ascending: true })
        .range(from, to),
    ),
    supabaseAdmin.from("movies").select("id", { count: "exact", head: true }).eq("published", true),
    supabaseAdmin.from("series").select("id", { count: "exact", head: true }).eq("published", true),
    supabaseAdmin.from("episodes").select("id", { count: "exact", head: true }),
    schemaSupport.hasColumns
      ? supabaseAdmin
          .from("movies")
          .select("id", { count: "exact", head: true })
          .eq("published", true)
          .not("munowatch_id", "is", null)
      : Promise.resolve({ count: null as number | null }),
    schemaSupport.hasColumns
      ? supabaseAdmin
          .from("series")
          .select("id", { count: "exact", head: true })
          .eq("published", true)
          .not("munowatch_id", "is", null)
      : Promise.resolve({ count: null as number | null }),
    schemaSupport.hasColumns
      ? supabaseAdmin
          .from("episodes")
          .select("id", { count: "exact", head: true })
          .not("munowatch_episode_id", "is", null)
      : Promise.resolve({ count: null as number | null }),
    supabaseAdmin.from("categories").select("id, name, slug"),
    Promise.resolve({ data: [] as MunowatchAnalytics["channels"] }),
    schemaSupport.hasLogsTable
      ? supabaseAdmin
          .from("munowatch_sync_logs")
          .select("*")
          .not("trigger_type", "in", "(config,app_settings_maintenance,app_settings_whatsapp_welcome)")
          .order("started_at", { ascending: false })
          .limit(15)
      : Promise.resolve({ data: [] as MunowatchAnalytics["logs"] }),
  ]);

  type MovieAnalyticsRow = {
    id: string;
    slug: string;
    title: string;
    vj_name: string;
    poster_url: string;
    created_at: string;
    updated_at: string;
    munowatch_id?: string | null;
    munowatch_section?: string;
    munowatch_size?: string;
    munowatch_synced_at?: string | null;
  };
  type SeriesAnalyticsRow = {
    id: string;
    slug: string;
    title: string;
    vj_name: string;
    poster_url: string;
    created_at: string;
    updated_at: string;
    munowatch_id?: string | null;
    munowatch_synced_at?: string | null;
  };
  type EpisodeAnalyticsRow = {
    id: string;
    created_at: string;
    updated_at: string;
    munowatch_episode_id?: string | null;
    munowatch_size?: string;
  };

  const movieRows = (moviesRes.data ?? []) as unknown as MovieAnalyticsRow[];
  const seriesRows = (seriesRes.data ?? []) as unknown as SeriesAnalyticsRow[];
  const episodeRows = (episodesRes.data ?? []) as unknown as EpisodeAnalyticsRow[];
  const channels = (channelsRes.data ?? []) as unknown as MunowatchAnalytics["channels"];
  const rawLogs = ((logsRes.data ?? []) as Array<Record<string, unknown>>).filter((row) => {
    const t = String(row["trigger_type"] ?? "");
    return t !== "config" && t !== "app_settings_maintenance";
  });
  const logs: MunowatchAnalytics["logs"] = rawLogs.map((row) => ({
    id: String(row["id"] ?? ""),
    started_at: String(row["started_at"] ?? ""),
    finished_at: typeof row["finished_at"] === "string" ? row["finished_at"] : null,
    status: String(row["status"] ?? "unknown"),
    trigger_type: String(row["trigger_type"] ?? "manual"),
    movies_synced: Number(row["movies_synced"] ?? 0),
    series_synced: Number(row["series_synced"] ?? 0),
    seasons_synced: Number(row["seasons_synced"] ?? 0),
    episodes_synced: Number(row["episodes_synced"] ?? 0),
    channels_synced: Number(row["channels_synced"] ?? 0),
    newly_added: Number(row["newly_added"] ?? 0),
    new_titles: Array.isArray(row["new_titles"])
      ? (row["new_titles"] as Array<{ id: string; title: string; kind: string; vj: string }>)
      : [],
    stats_snapshot:
      row["stats_snapshot"] && typeof row["stats_snapshot"] === "object"
        ? {
            latestUpstreamTimestamp:
              typeof (row["stats_snapshot"] as Record<string, unknown>)[
                "latestUpstreamTimestamp"
              ] === "string"
                ? String(
                    (row["stats_snapshot"] as Record<string, unknown>)["latestUpstreamTimestamp"],
                  )
                : null,
          }
        : null,
    errors: Array.isArray(row["errors"]) ? row["errors"].map(String) : [],
    last_error: typeof row["last_error"] === "string" ? row["last_error"] : null,
  }));

  const munowatchMovies = movieRows.filter((m) => Boolean(m.munowatch_id));
  const munowatchSeries = seriesRows.filter((s) => Boolean(s.munowatch_id));
  const munowatchEpisodes = episodeRows.filter((e) => Boolean(e.munowatch_episode_id));

  const moviesAddedToday = movieRows.filter((m) => m.created_at?.slice(0, 10) === todayDate);
  const seriesAddedToday = seriesRows.filter((s) => s.created_at?.slice(0, 10) === todayDate);
  const episodesAddedToday = episodeRows.filter((e) => e.created_at?.slice(0, 10) === todayDate);

  const itemsUpdatedToday =
    movieRows.filter((m) => (m.munowatch_synced_at || m.updated_at)?.slice(0, 10) === todayDate)
      .length +
    seriesRows.filter((s) => (s.munowatch_synced_at || s.updated_at)?.slice(0, 10) === todayDate)
      .length;

  const syncRunsToday = logs.filter((l) => l.started_at?.slice(0, 10) === todayDate).length;

  const newTitlesToday = [
    ...moviesAddedToday.map((m) => ({
      id: m.id,
      slug: m.slug,
      title: m.title,
      kind: "movie" as const,
      vjName: normalizeVjName(m.vj_name),
      section: m.munowatch_section || "",
      posterUrl: m.poster_url || "",
      createdAt: m.created_at,
    })),
    ...seriesAddedToday.map((s) => ({
      id: s.id,
      slug: s.slug,
      title: s.title,
      kind: "series" as const,
      vjName: normalizeVjName(s.vj_name),
      section: "Series",
      posterUrl: s.poster_url || "",
      createdAt: s.created_at,
    })),
  ]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, 24);

  // Aggregate VJ stats
  const vjMap = new Map<
    string,
    {
      name: string;
      movieCount: number;
      seriesCount: number;
      sections: Set<string>;
      samplePoster: string;
    }
  >();
  for (const m of movieRows) {
    const vj = normalizeVjName(m.vj_name);
    if (!vj) continue;
    const entry = vjMap.get(vj) ?? {
      name: vj,
      movieCount: 0,
      seriesCount: 0,
      sections: new Set<string>(),
      samplePoster: m.poster_url || "",
    };
    entry.movieCount++;
    if (m.munowatch_section) entry.sections.add(m.munowatch_section);
    if (!entry.samplePoster && m.poster_url) entry.samplePoster = m.poster_url;
    vjMap.set(vj, entry);
  }
  for (const s of seriesRows) {
    const vj = normalizeVjName(s.vj_name);
    if (!vj) continue;
    const entry = vjMap.get(vj) ?? {
      name: vj,
      movieCount: 0,
      seriesCount: 0,
      sections: new Set<string>(),
      samplePoster: s.poster_url || "",
    };
    entry.seriesCount++;
    entry.sections.add("Series");
    if (!entry.samplePoster && s.poster_url) entry.samplePoster = s.poster_url;
    vjMap.set(vj, entry);
  }

  const vjs = Array.from(vjMap.values())
    .map((v) => ({
      name: v.name,
      movieCount: v.movieCount,
      seriesCount: v.seriesCount,
      totalCount: v.movieCount + v.seriesCount,
      sections: Array.from(v.sections),
      samplePoster: v.samplePoster,
    }))
    .sort((a, b) => b.totalCount - a.totalCount || a.name.localeCompare(b.name));

  // Aggregate section breakdown
  const sectionCounts = new Map<string, number>();
  for (const m of movieRows) {
    const sec = (m.munowatch_section || "").trim();
    if (!sec) continue;
    sectionCounts.set(sec, (sectionCounts.get(sec) ?? 0) + 1);
  }
  const sections = Array.from(sectionCounts.entries())
    .map(([name, count]) => ({ name, slug: slugify(name), count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  // Estimate total library size in GB
  let totalBytes = 0;
  for (const m of movieRows) {
    totalBytes += parseMunowatchSizeBytes(m.munowatch_size) ?? 0;
  }
  for (const e of episodeRows) {
    totalBytes += parseMunowatchSizeBytes(e.munowatch_size) ?? 0;
  }
  const estimatedTotalGb = Math.round((totalBytes / 1024 ** 3) * 100) / 100;

  const totalLiveViewers = channels.reduce((sum, ch) => sum + parseViewersCount(ch.viewers), 0);

  const lastLog = logs[0];
  const lastSyncAt = lastLog?.finished_at || munowatchLastSyncAt || null;
  const lastSyncStatus = lastLog?.status || munowatchLastSyncStatus || null;
  const latestSnapshot = lastLog?.stats_snapshot as
    { latestUpstreamTimestamp?: string | null } | undefined;

  const nextEstimatedSyncAt = lastSyncAt
    ? new Date(Date.parse(lastSyncAt) + intervalMinutes * 60_000).toISOString()
    : munowatchSchedulerStartedAtMs > 0
      ? new Date(munowatchSchedulerStartedAtMs + intervalMinutes * 60_000).toISOString()
      : null;

  return {
    baseUrl: munowatchBaseUrl(),
    today: {
      date: todayDate,
      moviesAddedToday: moviesAddedToday.length,
      seriesAddedToday: seriesAddedToday.length,
      episodesAddedToday: episodesAddedToday.length,
      totalAddedToday:
        moviesAddedToday.length + seriesAddedToday.length + episodesAddedToday.length,
      itemsUpdatedToday,
      syncRunsToday,
      latestUpstreamTimestamp: latestSnapshot?.latestUpstreamTimestamp ?? null,
      newTitlesToday,
    },
    totals: {
      totalMovies: typeof moviesCountRes.count === "number" ? moviesCountRes.count : movieRows.length,
      munowatchMovies:
        typeof mwMoviesCountRes.count === "number" ? mwMoviesCountRes.count : munowatchMovies.length,
      totalSeries: typeof seriesCountRes.count === "number" ? seriesCountRes.count : seriesRows.length,
      munowatchSeries:
        typeof mwSeriesCountRes.count === "number" ? mwSeriesCountRes.count : munowatchSeries.length,
      totalEpisodes:
        typeof episodesCountRes.count === "number" ? episodesCountRes.count : episodeRows.length,
      munowatchEpisodes:
        typeof mwEpisodesCountRes.count === "number"
          ? mwEpisodesCountRes.count
          : munowatchEpisodes.length,
      liveChannelsCount: channels.length,
      totalLiveViewers,
      uniqueVjsCount: vjs.length,
      sectionsCount: Math.max(sections.length, catsRes.data?.length ?? 0),
      estimatedTotalGb,
    },
    vjs,
    sections,
    channels,
    scheduler: {
      enabled: true,
      intervalMinutes,
      schedulerActive: munowatchSchedulerStarted,
      isSyncing: activeMunowatchSync !== null,
      lastSyncAt,
      lastSyncStatus,
      nextEstimatedSyncAt,
    },
    logs,
  };
}

/**
 * Starts the automatic Munowatch background updater in long-lived Node runtimes.
 * - Immediately performs a non-blocking boot sync whenever `MUNOWATCH_API_KEY` is configured
 *   and Munowatch has not completed a sync within the configured interval (or has stub rows).
 * - Schedules recurring automatic updates every `MUNOWATCH_SYNC_INTERVAL_MINUTES` (default 15m).
 */
export function ensureMunowatchScheduler() {
  if (MUNOWATCH_API_DISCONNECTED) return;
  if (munowatchSchedulerStarted) return;
  const isWorkers =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
  if (isWorkers || typeof process === "undefined" || process.env["VITEST"]) return;

  munowatchSchedulerStarted = true;
  munowatchSchedulerStartedAtMs = Date.now();
  const intervalMs = getMunowatchSyncIntervalMinutes() * 60 * 1000;

  // Non-blocking boot check: auto-sync Munowatch/SoftWatch immediately if stale or never synced (or stub rows exist)
  void (async () => {
    try {
      if (!isMunowatchApiKeyConfigured() && !isSoftwatchBackupAvailable()) return;
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const [lastSuccessRes, stubTitleRes, stubDescRes] = await Promise.all([
        supabaseAdmin
          .from("munowatch_sync_logs")
          .select("finished_at, started_at")
          .in("status", ["success", "partial"])
          .neq("trigger_type", "config")
          .order("started_at", { ascending: false })
          .limit(1),
        supabaseAdmin
          .from("movies")
          .select("id")
          .eq("published", true)
          .ilike("title", "Media #%")
          .limit(1),
        supabaseAdmin
          .from("movies")
          .select("id")
          .eq("published", true)
          .ilike("description", "%Available for instant high-speed streaming%")
          .limit(1),
      ]);

      const lastRow = lastSuccessRes.data?.[0];
      const lastSyncTs = lastRow?.finished_at || lastRow?.started_at || null;
      const lastSyncMs = lastSyncTs ? Date.parse(lastSyncTs) : 0;
      const isStaleOrNeverSynced = !lastSyncMs || Date.now() - lastSyncMs >= intervalMs;
      const stubCount = (stubTitleRes.data?.length ?? 0) + (stubDescRes.data?.length ?? 0);

      if (isStaleOrNeverSynced || stubCount > 0) {
        const res = await syncMunowatchCatalog({
          triggerType: "boot",
          discoverViaSearch: true,
          includeSeriesDetails: true,
        });
        if (res.status === "failed") {
          return;
        }
      }

      // Automatically backfill legacy Munowatch movies/series stuck on the default current year
      for (let pass = 0; pass < 20; pass++) {
        const repaired = await backfillMunowatchReleaseYears({ limit: 250 });
        if (
          repaired.remainingCandidates <= 0 ||
          (repaired.moviesChecked === 0 && repaired.seriesChecked === 0)
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 300));
      }
    } catch (err) {
      console.error(
        "[Munowatch Boot Sync] warning:",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();

  const timer = setInterval(() => {
    syncMunowatchCatalog({
      triggerType: "scheduled",
      discoverViaSearch: true,
      includeSeriesDetails: true,
    })
      .then((res) => {
        if (res.status !== "failed") {
          return backfillMunowatchReleaseYears({ limit: 250 });
        }
        return undefined;
      })
      .catch((err) => {
        console.error("[Munowatch Scheduled Sync] failed:", err);
      });
  }, intervalMs);

  if (typeof timer === "object" && "unref" in timer) {
    timer.unref();
  }
}
