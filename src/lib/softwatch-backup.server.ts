// Server-only temporary backup adapter for SoftWatch (`https://softwatch.ai.studio`)
// plus local snapshot fallback (`/public/assets/aistudio/dashboard_96787ba3.json`).
// Used automatically whenever the primary MunoWatch API (`mumowatch.ai.studio`) is degraded (502/503/504),
// and seamlessly yields back to MunoWatch as soon as the primary API recovers.
// Never import this file into browser bundles.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUNDLED_SOFTWATCH_CATALOG_INDEX,
  BUNDLED_SOFTWATCH_DASHBOARD_SNAPSHOT,
} from "./data/softwatch-bundled";
import type {
  MunowatchDashboardItem,
  MunowatchDashboardResponse,
  MunowatchDashboardSection,
  MunowatchMovieDetail,
  MunowatchSearchResponse,
  MunowatchSeriesDetail,
  MunowatchSeriesEpisode,
  MunowatchSeriesSeason,
} from "./munowatch.server";

export const SOFTWATCH_BACKUP_BASE_URL = "https://softwatch.ai.studio";
const LOCAL_SNAPSHOT_REL_PATH = "public/assets/aistudio/dashboard_96787ba3.json";
const FULL_INDEX_REL_PATH = "public/assets/aistudio/softwatch_catalog_index.json";
const BACKUP_DASHBOARD_CACHE_TTL_MS = 5 * 60_000; // 5m fresh cache
const BACKUP_DASHBOARD_STALE_TTL_MS = 30 * 60_000; // 30m SWR window so playback never blocks on /dashboard
const FULL_CATALOG_LIVE_REFRESH_TTL_MS = 30 * 60_000; // 30m polite background refresh for newly added SoftWatch titles
const BACKUP_TIMEOUT_MS = 5_000;
const BACKUP_SEARCH_TIMEOUT_MS = 900;
const BACKUP_SEARCH_FAIL_COOLDOWN_MS = 25_000;
let lastSearchLiveFailAt = 0;
let lastFullCatalogLiveRefreshAt = 0;
let inFlightFullCatalogRefresh: Promise<void> | null = null;

type SoftwatchMovieItem = {
  id: string | number;
  title?: string;
  description?: string;
  poster?: string;
  backdrop?: string;
  releaseYear?: number | string | null;
  genres?: string[];
  durationMinutes?: number | string | null;
  language?: string;
  translator?: string;
  rating?: number;
  quality?: string;
  requiresVip?: boolean;
  viewsCount?: number;
  director?: string;
  country?: string;
  ageRating?: string;
  trailerUrl?: string;
  cast?: string[];
  videoUrl?: string | null;
  playingurl?: string | null;
  size?: string;
  rawDuration?: string;
};

type SoftwatchEpisodeItem = {
  id: string | number;
  seriesId?: string | number;
  seasonNumber?: number | string;
  episodeNumber?: number | string;
  title?: string;
  description?: string;
  durationMinutes?: number | string | null;
  thumbnail?: string | null;
  requiresVip?: boolean;
  size?: string;
  rawDuration?: string;
  videoUrl?: string | null;
  playingurl?: string | null;
};

type SoftwatchSeasonItem = {
  seasonNumber?: number | string;
  title?: string;
  episodeCount?: number;
  episodes?: SoftwatchEpisodeItem[];
};

type SoftwatchSeriesItem = {
  id: string | number;
  title?: string;
  description?: string;
  poster?: string;
  backdrop?: string;
  releaseYear?: number | string | null;
  genres?: string[];
  seasonsCount?: number;
  totalEpisodesCount?: number;
  language?: string;
  translator?: string;
  rating?: number;
  quality?: string;
  requiresVip?: boolean;
  director?: string;
  country?: string;
  ageRating?: string;
  trailerUrl?: string;
  cast?: string[];
  seasons?: SoftwatchSeasonItem[];
};

type SoftwatchDashboardPayload = {
  featured?: SoftwatchMovieItem[];
  latestUploads?: SoftwatchMovieItem[];
  popularMovies?: SoftwatchMovieItem[];
  popularSeries?: SoftwatchSeriesItem[];
  actionMovies?: SoftwatchMovieItem[];
  sciFiMovies?: SoftwatchMovieItem[];
  romanceDrama?: SoftwatchMovieItem[];
  horrorThriller?: SoftwatchMovieItem[];
  vjTranslated?: SoftwatchMovieItem[];
};

type SoftwatchIndex = {
  raw: SoftwatchDashboardPayload;
  moviesById: Map<string, SoftwatchMovieItem>;
  seriesById: Map<string, SoftwatchSeriesItem>;
  episodeToSeriesId: Map<string, string>;
  episodeById: Map<string, SoftwatchEpisodeItem & { parentSeries: SoftwatchSeriesItem }>;
  loadedAt: number;
  source: "live" | "snapshot";
};

type FastLocalStreamEntry = {
  rawUrl: string;
  quality: string;
  title: string | null;
  vjName: string | null;
  isMovie: boolean;
};

let cachedIndex: SoftwatchIndex | null = null;
let cachedSnapshotIndex: SoftwatchIndex | null = null;
let cachedFastLocalStreamMap: Map<string, FastLocalStreamEntry> | null = null;
let inFlightDashboardLoad: Promise<SoftwatchIndex | null> | null = null;

/**
 * Legacy upstream media hosts currently returning persistent HTTP 503 or DNS/connection failures.
 * When a SoftWatch entry points to one of these hosts, we automatically check for a healthy
 * alternate copy of the same title (or live SoftWatch refresh) before falling back to it.
 */
const OFFLINE_BACKUP_MEDIA_HOSTS = new Set<string>([
  "munoserver56.club",
  "munoserver64.club",
  "munoserver10.club",
  "munoserver9.club",
  "munoserver67.club",
  "munoserver13.club",
  "s822330132.onlinehome.us",
  "act.iuk.mybluehost.me",
  "labamuno.com",
  "munolaba.com",
]);

export function isKnownOfflineBackupMediaUrl(raw: string | null | undefined): boolean {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return OFFLINE_BACKUP_MEDIA_HOSTS.has(host);
  } catch {
    return false;
  }
}

/** Encodes raw spaces/unsafe characters in CDN media URLs while verifying strict public HTTPS. */
export function normalizeBackupMediaUrl(
  raw: string | null | undefined,
  validateUrl: (u: string) => boolean,
): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" && parsed.hostname.toLowerCase().endsWith(".b-cdn.net")) {
      parsed.protocol = "https:";
    }
    const normalized = parsed.toString();
    return validateUrl(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

function resolveSoftwatchAssetCandidates(relPath: string, fileName: string): string[] {
  const candidates: string[] = [];
  try {
    const cwd = typeof process !== "undefined" && typeof process.cwd === "function" ? process.cwd() : "";
    if (cwd) {
      candidates.push(
        path.resolve(cwd, relPath),
        path.resolve(cwd, "dist/client/assets/aistudio", fileName),
        path.resolve(cwd, ".vercel/output/static/assets/aistudio", fileName),
      );
    }
  } catch {
    // Edge runtimes (e.g. Cloudflare Workers) may not expose process.cwd()
  }
  try {
    if (typeof import.meta?.url === "string" && import.meta.url.startsWith("file:")) {
      const moduleDir = path.dirname(fileURLToPath(import.meta.url));
      candidates.push(
        path.resolve(moduleDir, "../public/assets/aistudio", fileName),
        path.resolve(moduleDir, "../../public/assets/aistudio", fileName),
        path.resolve(moduleDir, "../../../public/assets/aistudio", fileName),
      );
    }
  } catch {
    // Ignore when import.meta.url is non-file in edge bundles
  }
  return Array.from(new Set(candidates));
}

function readLocalSnapshotPayload(): SoftwatchDashboardPayload | null {
  const candidates = resolveSoftwatchAssetCandidates(
    LOCAL_SNAPSHOT_REL_PATH,
    "dashboard_96787ba3.json",
  );
  for (const filePath of candidates) {
    try {
      if (typeof fs?.existsSync !== "function" || !fs.existsSync(filePath)) continue;
      const text = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(text) as SoftwatchDashboardPayload;
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // try next path
    }
  }
  if (BUNDLED_SOFTWATCH_DASHBOARD_SNAPSHOT && typeof BUNDLED_SOFTWATCH_DASHBOARD_SNAPSHOT === "object") {
    return BUNDLED_SOFTWATCH_DASHBOARD_SNAPSHOT as unknown as SoftwatchDashboardPayload;
  }
  return null;
}

type SoftwatchFullIndexPayload = {
  harvestedAt?: string;
  movies?: SoftwatchMovieItem[];
  series?: SoftwatchSeriesItem[];
};

let cachedFullIndexPayload: SoftwatchFullIndexPayload | null | undefined = undefined;

function readFullCatalogIndexPayload(): SoftwatchFullIndexPayload | null {
  if (cachedFullIndexPayload !== undefined) return cachedFullIndexPayload;
  const candidates = resolveSoftwatchAssetCandidates(
    FULL_INDEX_REL_PATH,
    "softwatch_catalog_index.json",
  );
  for (const filePath of candidates) {
    try {
      if (typeof fs?.existsSync !== "function" || !fs.existsSync(filePath)) continue;
      const text = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(text) as SoftwatchFullIndexPayload;
      if (parsed && typeof parsed === "object" && (Array.isArray(parsed.movies) || Array.isArray(parsed.series))) {
        cachedFullIndexPayload = parsed;
        return cachedFullIndexPayload;
      }
    } catch {
      // try next path
    }
  }
  const bundled = BUNDLED_SOFTWATCH_CATALOG_INDEX as unknown as SoftwatchFullIndexPayload | null;
  if (bundled && typeof bundled === "object" && (Array.isArray(bundled.movies) || Array.isArray(bundled.series))) {
    cachedFullIndexPayload = bundled;
    return cachedFullIndexPayload;
  }
  cachedFullIndexPayload = null;
  return null;
}

function getSeriesEpisodeCount(series: SoftwatchSeriesItem): number {
  const inlineCount = (series.seasons ?? []).reduce((sum, s) => sum + (s.episodes?.length ?? 0), 0);
  return Math.max(inlineCount, Number(series.totalEpisodesCount ?? 0) || 0);
}

function pickPreferredBackupRawUrl(
  primary: string | null | undefined,
  secondary: string | null | undefined,
): string | null {
  const a = primary?.trim() || null;
  const b = secondary?.trim() || null;
  if (!a) return b;
  if (!b) return a;
  const aDead = isKnownOfflineBackupMediaUrl(a);
  const bDead = isKnownOfflineBackupMediaUrl(b);
  if (aDead && !bDead) return b;
  return a;
}

const SOFTWATCH_NON_GENRE_LABELS = new Set<string>([
  "featured",
  "latest on munowatch",
  "latest uploads",
  "most liked",
  "you may also like",
  "favourites",
  "favorites",
  "series",
  "tv series",
  "movies",
  "movie",
  "vj translated",
  "translated",
  "popular",
  "trending",
]);

function extractRealSoftwatchGenres(genres: string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of genres ?? []) {
    const clean = String(raw ?? "").trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (SOFTWATCH_NON_GENRE_LABELS.has(lower)) continue;
    const display = lower === "sci fi" || lower === "science fiction" ? "Sci-Fi" : clean;
    const key = display.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(display);
  }
  return out;
}

function pickBestSoftwatchReleaseYear(
  preferred: number | string | null | undefined,
  fallback: number | string | null | undefined,
): number | string | null {
  const currentYear = new Date().getUTCFullYear();
  const a = Number(preferred ?? 0);
  const b = Number(fallback ?? 0);
  const aValid = Number.isInteger(a) && a >= 1920 && a <= currentYear + 1;
  const bValid = Number.isInteger(b) && b >= 1920 && b <= currentYear + 1;
  // SoftWatch stamps every title with currentYear (2026) as a placeholder; never let it clobber a verified historical year
  if (aValid && a < currentYear) return a;
  if (bValid && b < currentYear) return b;
  if (aValid) return a;
  if (bValid) return b;
  return preferred ?? fallback ?? null;
}

function mergeSoftwatchMovie(prev: SoftwatchMovieItem | undefined, next: SoftwatchMovieItem): SoftwatchMovieItem {
  if (!prev) return next;
  const prevRealGenres = extractRealSoftwatchGenres(prev.genres);
  const nextRealGenres = extractRealSoftwatchGenres(next.genres);
  const realGenres = prevRealGenres.length > 0 && nextRealGenres.length === 0
    ? prevRealGenres
    : nextRealGenres.length > 0 && prevRealGenres.length === 0
      ? nextRealGenres
      : Array.from(new Set([...nextRealGenres, ...prevRealGenres]));
  const genres = realGenres.length > 0 ? realGenres : Array.from(new Set([...(prev.genres ?? []), ...(next.genres ?? [])]));
  const bestUrl = pickPreferredBackupRawUrl(
    next.playingurl ?? next.videoUrl,
    prev.playingurl ?? prev.videoUrl,
  );
  const bestYear = pickBestSoftwatchReleaseYear(prev.releaseYear, next.releaseYear);
  const bestCountry = next.country?.trim() || prev.country?.trim() || "";
  return {
    ...prev,
    ...next,
    playingurl: bestUrl,
    videoUrl: bestUrl,
    releaseYear: bestYear,
    ...(bestCountry ? { country: bestCountry } : {}),
    ...(next.poster || prev.poster ? { poster: next.poster || prev.poster } : {}),
    ...(next.backdrop || prev.backdrop ? { backdrop: next.backdrop || prev.backdrop } : {}),
    ...(next.translator || prev.translator ? { translator: next.translator || prev.translator } : {}),
    ...(next.description || prev.description ? { description: next.description || prev.description } : {}),
    ...(genres.length > 0 ? { genres } : {}),
  };
}

function mergeSoftwatchSeries(prev: SoftwatchSeriesItem | undefined, next: SoftwatchSeriesItem): SoftwatchSeriesItem {
  if (!prev) return next;
  const prevInline = (prev.seasons ?? []).reduce((sum, s) => sum + (s.episodes?.length ?? 0), 0);
  const nextInline = (next.seasons ?? []).reduce((sum, s) => sum + (s.episodes?.length ?? 0), 0);
  const prevTotal = getSeriesEpisodeCount(prev);
  const nextTotal = getSeriesEpisodeCount(next);
  const useNextSeasons = nextInline > prevInline || (nextInline === prevInline && nextTotal > prevTotal);
  const prevRealGenres = extractRealSoftwatchGenres(prev.genres);
  const nextRealGenres = extractRealSoftwatchGenres(next.genres);
  const realGenres = prevRealGenres.length > 0 && nextRealGenres.length === 0
    ? prevRealGenres
    : nextRealGenres.length > 0 && prevRealGenres.length === 0
      ? nextRealGenres
      : Array.from(new Set([...nextRealGenres, ...prevRealGenres]));
  const genres = realGenres.length > 0 ? realGenres : Array.from(new Set([...(prev.genres ?? []), ...(next.genres ?? [])]));
  const bestYear = pickBestSoftwatchReleaseYear(prev.releaseYear, next.releaseYear);
  const bestCountry = next.country?.trim() || prev.country?.trim() || "";
  return {
    ...prev,
    ...next,
    releaseYear: bestYear,
    ...(bestCountry ? { country: bestCountry } : {}),
    ...(genres.length > 0 ? { genres } : {}),
    ...(useNextSeasons
      ? {
          ...(next.seasons ? { seasons: next.seasons } : {}),
          totalEpisodesCount: Math.max(prevTotal, nextTotal),
        }
      : {
          ...(prev.seasons ? { seasons: prev.seasons } : {}),
          totalEpisodesCount: Math.max(prevTotal, nextTotal),
        }),
  };
}

function registerSeriesIntoIndex(
  series: SoftwatchSeriesItem,
  seriesById: Map<string, SoftwatchSeriesItem>,
  episodeToSeriesId: Map<string, string>,
  episodeById: Map<string, SoftwatchEpisodeItem & { parentSeries: SoftwatchSeriesItem }>,
): void {
  const sid = String(series.id ?? "").trim();
  if (!sid) return;
  const merged = mergeSoftwatchSeries(seriesById.get(sid), series);
  seriesById.set(sid, merged);
  for (const season of merged.seasons ?? []) {
    for (const ep of season.episodes ?? []) {
      const eid = String(ep.id ?? "").trim();
      if (!eid) continue;
      episodeToSeriesId.set(eid, sid);
      episodeById.set(eid, { ...ep, parentSeries: merged });
    }
  }
}

function getLocalSnapshotIndex(): SoftwatchIndex | null {
  if (cachedSnapshotIndex) return cachedSnapshotIndex;
  const snapshot = readLocalSnapshotPayload();
  if (!snapshot) return null;
  cachedSnapshotIndex = buildIndex(snapshot, "snapshot");
  return cachedSnapshotIndex;
}

/**
 * Lightweight cold-start lookup map (id -> playback URL) that avoids merging genres,
 * descriptions, and full series trees across thousands of entries on cold Cloudflare Workers isolates.
 */
function getFastLocalStreamMap(): Map<string, FastLocalStreamEntry> {
  if (cachedFastLocalStreamMap) return cachedFastLocalStreamMap;
  const map = new Map<string, FastLocalStreamEntry>();

  const registerMovie = (item: SoftwatchMovieItem) => {
    const id = String(item.id ?? "").trim();
    if (!id) return;
    const rawUrl = (item.playingurl ?? item.videoUrl ?? "").trim();
    if (!rawUrl) return;
    const existing = map.get(id);
    if (!existing) {
      map.set(id, {
        rawUrl,
        quality: item.quality ?? "1080p",
        title: item.title ?? null,
        vjName: item.translator ?? null,
        isMovie: true,
      });
      return;
    }
    const preferred = pickPreferredBackupRawUrl(existing.rawUrl, rawUrl);
    if (preferred && preferred !== existing.rawUrl) {
      existing.rawUrl = preferred;
    }
  };

  const registerSeries = (series: SoftwatchSeriesItem) => {
    for (const season of series.seasons ?? []) {
      for (const ep of season.episodes ?? []) {
        const eid = String(ep.id ?? "").trim();
        if (!eid) continue;
        const rawUrl = (ep.playingurl ?? ep.videoUrl ?? "").trim();
        if (!rawUrl) continue;
        const existing = map.get(eid);
        if (!existing) {
          map.set(eid, {
            rawUrl,
            quality: series.quality ?? "1080p",
            title: series.title ?? null,
            vjName: series.translator ?? null,
            isMovie: false,
          });
        } else {
          const preferred = pickPreferredBackupRawUrl(existing.rawUrl, rawUrl);
          if (preferred && preferred !== existing.rawUrl) {
            existing.rawUrl = preferred;
          }
        }
      }
    }
  };

  const snapshot = readLocalSnapshotPayload();
  if (snapshot) {
    for (const list of [
      snapshot.featured,
      snapshot.latestUploads,
      snapshot.popularMovies,
      snapshot.actionMovies,
      snapshot.sciFiMovies,
      snapshot.romanceDrama,
      snapshot.horrorThriller,
      snapshot.vjTranslated,
    ]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item && typeof item === "object") registerMovie(item);
      }
    }
    for (const series of snapshot.popularSeries ?? []) {
      if (series && typeof series === "object") registerSeries(series);
    }
  }

  const fullIndex = readFullCatalogIndexPayload();
  if (fullIndex) {
    for (const item of fullIndex.movies ?? []) {
      if (item && typeof item === "object") registerMovie(item);
    }
    for (const series of fullIndex.series ?? []) {
      if (series && typeof series === "object") registerSeries(series);
    }
  }

  cachedFastLocalStreamMap = map;
  return map;
}

function buildIndex(raw: SoftwatchDashboardPayload, source: "live" | "snapshot"): SoftwatchIndex {
  const moviesById = new Map<string, SoftwatchMovieItem>();
  const seriesById = new Map<string, SoftwatchSeriesItem>();
  const episodeToSeriesId = new Map<string, string>();
  const episodeById = new Map<string, SoftwatchEpisodeItem & { parentSeries: SoftwatchSeriesItem }>();

  // 1. Live/snapshot dashboard items first so fresh top-of-page dashboard metadata takes priority
  const movieLists: Array<SoftwatchMovieItem[] | undefined> = [
    raw.featured,
    raw.latestUploads,
    raw.popularMovies,
    raw.actionMovies,
    raw.sciFiMovies,
    raw.romanceDrama,
    raw.horrorThriller,
    raw.vjTranslated,
  ];
  for (const list of movieLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const id = String(item.id ?? "").trim();
      if (!id) continue;
      moviesById.set(id, mergeSoftwatchMovie(moviesById.get(id), item));
    }
  }

  if (Array.isArray(raw.popularSeries)) {
    for (const series of raw.popularSeries) {
      if (!series || typeof series !== "object") continue;
      registerSeriesIntoIndex(series, seriesById, episodeToSeriesId, episodeById);
    }
  }

  // 2. Merge the full harvested SoftWatch catalog index (all movies & multi-episode series)
  //    so browse/series/watch/download immediately surface the complete catalog.
  const fullIndex = readFullCatalogIndexPayload();
  if (fullIndex) {
    for (const item of fullIndex.movies ?? []) {
      if (!item || typeof item !== "object") continue;
      const id = String(item.id ?? "").trim();
      if (!id) continue;
      // Preserve live dashboard item fields while enriching missing metadata
      const existing = moviesById.get(id);
      moviesById.set(id, existing ? mergeSoftwatchMovie(item, existing) : item);
    }
    for (const series of fullIndex.series ?? []) {
      if (!series || typeof series !== "object") continue;
      registerSeriesIntoIndex(series, seriesById, episodeToSeriesId, episodeById);
    }
  }

  return {
    raw,
    moviesById,
    seriesById,
    episodeToSeriesId,
    episodeById,
    loadedAt: Date.now(),
    source,
  };
}

/**
 * Politely refreshes newly added movies & multi-episode series from live SoftWatch `/api/movies`,
 * `/api/series`, and vowel search buckets in the background at most once every 30 minutes.
 * Never blocks user requests and is skipped in unit tests so test mocks stay deterministic.
 */
function triggerLiveFullCatalogRefresh(targetIndex: SoftwatchIndex): void {
  if (typeof process !== "undefined" && process.env?.["VITEST"]) return;
  const now = Date.now();
  if (inFlightFullCatalogRefresh) return;
  if (lastFullCatalogLiveRefreshAt > 0 && now - lastFullCatalogLiveRefreshAt < FULL_CATALOG_LIVE_REFRESH_TTL_MS) {
    return;
  }

  lastFullCatalogLiveRefreshAt = now;
  inFlightFullCatalogRefresh = (async () => {
    const headers = {
      Accept: "application/json",
      "User-Agent": "MovieStream/1.0 (+https://moviestream.app)",
    };
    const fetchJsonSafe = async <T,>(endpoint: string): Promise<T | null> => {
      try {
        const res = await fetch(`${SOFTWATCH_BACKUP_BASE_URL}${endpoint}`, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok || !(res.headers.get("content-type") ?? "").toLowerCase().includes("json")) {
          return null;
        }
        return (await res.json()) as T;
      } catch {
        return null;
      }
    };

    const [moviesRes, seriesRes] = await Promise.all([
      fetchJsonSafe<{ movies?: SoftwatchMovieItem[] }>("/api/movies?limit=1000"),
      fetchJsonSafe<{ series?: SoftwatchSeriesItem[] }>("/api/series?limit=1000"),
    ]);

    for (const m of moviesRes?.movies ?? []) {
      if (!m || typeof m !== "object") continue;
      const id = String(m.id ?? "").trim();
      if (!id) continue;
      targetIndex.moviesById.set(id, mergeSoftwatchMovie(targetIndex.moviesById.get(id), m));
    }
    for (const s of seriesRes?.series ?? []) {
      if (!s || typeof s !== "object") continue;
      registerSeriesIntoIndex(s, targetIndex.seriesById, targetIndex.episodeToSeriesId, targetIndex.episodeById);
    }

    // Refresh recent titles across common vowel/consonant buckets in small batches of 4
    const buckets = ["a", "e", "i", "o", "u", "s", "t", "r"];
    for (let i = 0; i < buckets.length; i += 4) {
      const chunk = buckets.slice(i, i + 4);
      const hits = await Promise.all(
        chunk.map((q) =>
          fetchJsonSafe<{ movies?: SoftwatchMovieItem[]; series?: SoftwatchSeriesItem[] }>(
            `/api/search?q=${encodeURIComponent(q)}`,
          ),
        ),
      );
      for (const hit of hits) {
        for (const m of hit?.movies ?? []) {
          if (!m || typeof m !== "object") continue;
          const id = String(m.id ?? "").trim();
          if (!id) continue;
          targetIndex.moviesById.set(id, mergeSoftwatchMovie(targetIndex.moviesById.get(id), m));
        }
        for (const s of hit?.series ?? []) {
          if (!s || typeof s !== "object") continue;
          registerSeriesIntoIndex(s, targetIndex.seriesById, targetIndex.episodeToSeriesId, targetIndex.episodeById);
        }
      }
    }
  })().finally(() => {
    inFlightFullCatalogRefresh = null;
  });
}

function isWorkersRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

function triggerLiveDashboardRefresh(): Promise<SoftwatchIndex | null> {
  const isWorkers = isWorkersRuntime();
  if (!isWorkers && inFlightDashboardLoad) return inFlightDashboardLoad;

  const work = (async () => {
    try {
      const res = await fetch(`${SOFTWATCH_BACKUP_BASE_URL}/dashboard`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "MovieStream/1.0 (+https://moviestream.app)",
        },
        signal: AbortSignal.timeout(BACKUP_TIMEOUT_MS),
      });
      if (res.ok) {
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        if (ct.includes("json")) {
          const payload = (await res.json()) as SoftwatchDashboardPayload;
          if (payload && typeof payload === "object") {
            const nextIndex = buildIndex(payload, "live");
            cachedIndex = nextIndex;
            if (!isWorkers) {
              triggerLiveFullCatalogRefresh(nextIndex);
            }
            return cachedIndex;
          }
        }
      }
    } catch {
      // Fall through to cached live index or local snapshot
    }

    if (cachedIndex) return cachedIndex;

    const snapshotIdx = getLocalSnapshotIndex();
    if (snapshotIdx) {
      cachedIndex = snapshotIdx;
      return cachedIndex;
    }
    return null;
  })();

  if (!isWorkers) {
    inFlightDashboardLoad = work;
    void work.finally(() => {
      if (inFlightDashboardLoad === work) {
        inFlightDashboardLoad = null;
      }
    });
  }

  return work;
}

async function loadSoftwatchIndex(
  options: { forceRefresh?: boolean; preferInstantSnapshot?: boolean } = {},
): Promise<SoftwatchIndex | null> {
  const now = Date.now();
  const isWorkers = isWorkersRuntime();
  if (!options.forceRefresh && cachedIndex) {
    const age = now - cachedIndex.loadedAt;
    if (cachedIndex.source === "live" && age < BACKUP_DASHBOARD_CACHE_TTL_MS) {
      return cachedIndex;
    }
    if (age < BACKUP_DASHBOARD_STALE_TTL_MS) {
      // Stale-while-revalidate: serve immediately in 0ms; only refresh in background on Node.js
      if (!isWorkers) {
        void triggerLiveDashboardRefresh().catch(() => {});
      }
      return cachedIndex;
    }
  }

  // On cold starts for playback/detail lookups, serve the local snapshot in <2ms while warming
  // live /dashboard asynchronously on Node.js so playback never stalls on a cold SoftWatch container.
  if (!options.forceRefresh && options.preferInstantSnapshot) {
    const snapshotIdx = getLocalSnapshotIndex();
    if (snapshotIdx) {
      cachedIndex = snapshotIdx;
      if (!isWorkers) {
        void triggerLiveDashboardRefresh().catch(() => {});
      }
      return snapshotIdx;
    }
  }

  return triggerLiveDashboardRefresh();
}

function mapSoftwatchMovieToDashboardItem(
  item: SoftwatchMovieItem,
  sectionName: string,
  validateUrl: (u: string) => boolean,
): MunowatchDashboardItem {
  const rawUrl = item.playingurl ?? item.videoUrl ?? null;
  const normalizedUrl = normalizeBackupMediaUrl(rawUrl, validateUrl);
  const realGenres = extractRealSoftwatchGenres(item.genres);
  const genreLabel = realGenres[0] ?? sectionName;
  const durationStr =
    typeof item.durationMinutes === "number" && item.durationMinutes > 0
      ? `${item.durationMinutes} min`
      : item.rawDuration || undefined;

  const image = item.poster || item.backdrop;
  const vj = item.translator;

  return {
    id: String(item.id),
    title: (item.title ?? "").trim(),
    ...(image ? { image } : {}),
    ...(vj ? { vj } : {}),
    quality: item.quality || "1080p",
    ...(durationStr ? { duration: durationStr } : {}),
    media_type: "MOVIE",
    type: "MOVIE",
    is_series: false,
    section: sectionName,
    category_name: genreLabel,
    ...(realGenres.length > 0 ? { genres: realGenres } : {}),
    ...(item.country?.trim() ? { country: item.country.trim() } : {}),
    ...(item.description ? { description: item.description } : {}),
    ...(item.size ? { size: item.size } : {}),
    playingurl: normalizedUrl,
    release_year: item.releaseYear ?? null,
    ...(typeof item.rating === "number" ? { rating: item.rating } : {}),
    ...(item.language ? { language: item.language } : {}),
  };
}

function mapSoftwatchSeriesToDashboardItem(
  series: SoftwatchSeriesItem,
  validateUrl: (u: string) => boolean,
): MunowatchDashboardItem {
  const firstEp = series.seasons?.[0]?.episodes?.[0];
  const rawUrl = firstEp?.playingurl ?? firstEp?.videoUrl ?? null;
  const normalizedUrl = normalizeBackupMediaUrl(rawUrl, validateUrl);
  const durationMin = firstEp?.durationMinutes;
  const image = series.poster || series.backdrop;
  const vj = series.translator;
  const durationStr =
    typeof durationMin === "number" && durationMin > 0 ? `${durationMin} min` : undefined;
  const episodeCount = Math.max(1, getSeriesEpisodeCount(series));
  const seasonCount = Math.max(1, Number(series.seasonsCount ?? series.seasons?.length ?? 1) || 1);
  const realGenres = extractRealSoftwatchGenres(series.genres);
  const genreLabel = realGenres[0] ?? "TV Series";

  return {
    id: String(series.id),
    title: (series.title ?? "").trim(),
    ...(image ? { image } : {}),
    ...(vj ? { vj } : {}),
    quality: series.quality || "1080p",
    ...(durationStr ? { duration: durationStr } : {}),
    media_type: "SERIES",
    type: "SERIES",
    is_series: true,
    series_code: String(series.id),
    section: "TV Series",
    category_name: genreLabel,
    ...(realGenres.length > 0 ? { genres: realGenres } : {}),
    ...(series.country?.trim() ? { country: series.country.trim() } : {}),
    ...(series.description ? { description: series.description } : {}),
    playingurl: normalizedUrl,
    release_year: series.releaseYear ?? null,
    ...(typeof series.rating === "number" ? { rating: series.rating } : {}),
    episode_count: episodeCount,
    season_count: seasonCount,
    ...(series.language ? { language: series.language } : {}),
  };
}

function mapSoftwatchSeriesToDetail(
  series: SoftwatchSeriesItem,
  validateUrl: (u: string) => boolean,
): MunowatchSeriesDetail {
  const seasons: MunowatchSeriesSeason[] = [];
  const allEpisodes: MunowatchSeriesEpisode[] = [];

  for (const s of series.seasons ?? []) {
    const sNum = Number(s.seasonNumber ?? 1) || 1;
    const mappedEps: MunowatchSeriesEpisode[] = [];
    for (const ep of s.episodes ?? []) {
      const epId = String(ep.id ?? "").trim();
      if (!epId) continue;
      const playUrl = normalizeBackupMediaUrl(ep.playingurl ?? ep.videoUrl, validateUrl);
      const mappedEp: MunowatchSeriesEpisode = {
        id: epId,
        title: (ep.title && ep.title.trim() ? ep.title : `Episode ${ep.episodeNumber ?? mappedEps.length + 1}`).trim(),
        season: sNum,
        season_number: sNum,
        episode: Number(ep.episodeNumber ?? mappedEps.length + 1) || mappedEps.length + 1,
        episode_number: Number(ep.episodeNumber ?? mappedEps.length + 1) || mappedEps.length + 1,
        series_code: String(series.id),
        image: ep.thumbnail || series.poster || null,
        vj: series.translator || null,
        duration: ep.durationMinutes ?? null,
        playingurl: playUrl,
        description: ep.description || series.description || null,
      };
      mappedEps.push(mappedEp);
      allEpisodes.push(mappedEp);
    }
    seasons.push({
      season: sNum,
      season_number: sNum,
      title: s.title || `Season ${sNum}`,
      series_code: String(series.id),
      image: series.poster || null,
      vj: series.translator || null,
      count: mappedEps.length,
      episodes: mappedEps,
    });
  }

  const realGenres = extractRealSoftwatchGenres(series.genres);
  return {
    title: (series.title ?? "").trim(),
    series_code: String(series.id),
    season_count: series.seasonsCount ?? seasons.length,
    episode_count: series.totalEpisodesCount ?? allEpisodes.length,
    count: allEpisodes.length,
    image: series.poster || series.backdrop || null,
    vj: series.translator || null,
    description: series.description || null,
    seasons,
    episodes: allEpisodes,
    seed_id: String(series.id),
    base_name: (series.title ?? "").trim(),
    release_year: series.releaseYear ?? null,
    ...(realGenres.length > 0 ? { genres: realGenres } : {}),
    ...(series.country?.trim() ? { country: series.country.trim() } : {}),
  };
}

/** Fetches dashboard + full indexed catalog from SoftWatch live backup (falling back to local snapshots). */
export async function fetchSoftwatchBackupDashboard(
  validateUrl: (u: string) => boolean,
): Promise<MunowatchDashboardResponse | null> {
  // Serve the bundled/local full SoftWatch catalog index in <30ms on cold start while
  // refreshing live /dashboard asynchronously in the background so search never stalls for 5s.
  const index = await loadSoftwatchIndex({ preferInstantSnapshot: true });
  if (!index) return null;

  const { raw } = index;
  const sections: MunowatchDashboardSection[] = [];
  const emittedMovieIds = new Set<string>();
  const isEpisodeDuplicate = (it: SoftwatchMovieItem | undefined): boolean => {
    if (!it || it.id == null) return true;
    const id = String(it.id).trim();
    if (!id || index.episodeById.has(id)) return true;
    return (it.genres ?? []).some((g) => /^series$/i.test(g.trim()));
  };
  const resolveMergedMovie = (it: SoftwatchMovieItem): SoftwatchMovieItem => {
    const id = String(it.id ?? "").trim();
    return (id && index.moviesById.get(id)) || it;
  };
  const pushSection = (title: string, items: SoftwatchMovieItem[] | undefined) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const filtered = items.filter((it) => !isEpisodeDuplicate(it)).map(resolveMergedMovie);
    if (filtered.length === 0) return;
    for (const it of filtered) {
      emittedMovieIds.add(String(it.id).trim());
    }
    sections.push({
      title,
      name: title,
      category: title,
      count: filtered.length,
      items: filtered.map((it) => mapSoftwatchMovieToDashboardItem(it, title, validateUrl)),
    });
  };

  // 1. Curated editorial rows first so Home & Latest stay fresh while using enriched real genres/years
  pushSection("Latest on Munowatch", raw.featured);
  pushSection("Latest Uploads", raw.latestUploads);
  pushSection("Most Liked", raw.popularMovies);
  pushSection("VJ Translated", raw.vjTranslated);

  // 2. Bucket all indexed movies by their real verified primary genre (never raw misclassified rows)
  const extraBuckets = new Map<string, SoftwatchMovieItem[]>();
  const addToBucket = (bucketName: string, movie: SoftwatchMovieItem) => {
    let list = extraBuckets.get(bucketName);
    if (!list) {
      list = [];
      extraBuckets.set(bucketName, list);
    }
    list.push(movie);
  };

  for (const [id, movie] of index.moviesById.entries()) {
    if (emittedMovieIds.has(id) || isEpisodeDuplicate(movie)) continue;
    const realGenres = extractRealSoftwatchGenres(movie.genres);
    const primaryGenre = realGenres[0] ?? (movie.translator ? "VJ Translated" : "Movies");
    addToBucket(primaryGenre, movie);
  }

  for (const [bucketTitle, bucketItems] of extraBuckets.entries()) {
    pushSection(bucketTitle, bucketItems);
  }

  // 3. Surface ALL indexed series (prioritizing multi-episode series first, then live dashboard order)
  const livePopularOrder = new Map<string, number>();
  (raw.popularSeries ?? []).forEach((s, idx) => {
    const sid = String(s?.id ?? "").trim();
    if (sid) livePopularOrder.set(sid, idx);
  });

  const allSeries = [...index.seriesById.values()].sort((a, b) => {
    const epDiff = getSeriesEpisodeCount(b) - getSeriesEpisodeCount(a);
    if (epDiff !== 0) return epDiff;
    const aLive = livePopularOrder.get(String(a.id)) ?? Number.MAX_SAFE_INTEGER;
    const bLive = livePopularOrder.get(String(b.id)) ?? Number.MAX_SAFE_INTEGER;
    if (aLive !== bLive) return aLive - bLive;
    return String(a.title ?? "").localeCompare(String(b.title ?? ""));
  });

  if (allSeries.length > 0) {
    sections.push({
      title: "TV Series",
      name: "TV Series",
      category: "TV Series",
      count: allSeries.length,
      items: allSeries.map((s) => mapSoftwatchSeriesToDashboardItem(s, validateUrl)),
    });
  }

  return {
    sections,
    unique_movies: index.moviesById.size,
    timestamp: new Date(index.loadedAt).toISOString(),
  };
}

/** Searches SoftWatch live `/search?q=...` (bounded tightly, falling back to filtering the loaded backup dashboard). */
export async function searchSoftwatchBackup(
  query: string,
  type: "all" | "movie" | "series",
  validateUrl: (u: string) => boolean,
  options: { timeoutMs?: number } = {},
): Promise<MunowatchSearchResponse | null> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return { query: "", movies: [], series: [] };

  const timeoutMs = Math.max(400, Math.min(options.timeoutMs ?? BACKUP_SEARCH_TIMEOUT_MS, BACKUP_TIMEOUT_MS));
  const now = Date.now();
  const skipLiveSearch = lastSearchLiveFailAt > 0 && now - lastSearchLiveFailAt < BACKUP_SEARCH_FAIL_COOLDOWN_MS;

  if (!skipLiveSearch) {
    try {
      const res = await fetch(
        `${SOFTWATCH_BACKUP_BASE_URL}/search?q=${encodeURIComponent(cleanQuery)}`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            "User-Agent": "MovieStream/1.0 (+https://moviestream.app)",
          },
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      if (res.ok && (res.headers.get("content-type") ?? "").toLowerCase().includes("json")) {
        lastSearchLiveFailAt = 0;
        const data = (await res.json()) as {
          movies?: SoftwatchMovieItem[];
          series?: SoftwatchSeriesItem[];
        };
        const movies =
          type === "series"
            ? []
            : (data.movies ?? []).map((m) =>
                mapSoftwatchMovieToDashboardItem(m, m.genres?.[0] || "Movies", validateUrl),
              );
        const series =
          type === "movie"
            ? []
            : (data.series ?? []).map((s) => mapSoftwatchSeriesToDetail(s, validateUrl));
        return {
          query: cleanQuery,
          type_filter: type,
          total: movies.length + series.length,
          movies,
          series,
        };
      }
      if (res.status >= 500) {
        lastSearchLiveFailAt = Date.now();
      }
    } catch {
      lastSearchLiveFailAt = Date.now();
      // Fall back to local backup index filtering below
    }
  }

  const index = await loadSoftwatchIndex({ preferInstantSnapshot: true });
  if (!index) return null;
  const qLower = cleanQuery.toLowerCase();
  const movies: MunowatchDashboardItem[] = [];
  const series: MunowatchSeriesDetail[] = [];

  if (type !== "series") {
    for (const m of index.moviesById.values()) {
      const hay = `${m.title ?? ""} ${m.translator ?? ""} ${m.description ?? ""}`.toLowerCase();
      if (hay.includes(qLower)) {
        movies.push(mapSoftwatchMovieToDashboardItem(m, m.genres?.[0] || "Movies", validateUrl));
      }
    }
  }
  if (type !== "movie") {
    for (const s of index.seriesById.values()) {
      const hay = `${s.title ?? ""} ${s.translator ?? ""} ${s.description ?? ""}`.toLowerCase();
      if (hay.includes(qLower)) {
        series.push(mapSoftwatchSeriesToDetail(s, validateUrl));
      }
    }
  }

  return {
    query: cleanQuery,
    type_filter: type,
    total: movies.length + series.length,
    movies,
    series,
  };
}

/** Fetches movie detail from SoftWatch index (0ms when warm) or live `/movie/:id`. */
export async function fetchSoftwatchBackupMovie(
  id: string,
  validateUrl: (u: string) => boolean,
): Promise<MunowatchMovieDetail | null> {
  const cleanId = id.trim();
  if (!cleanId) return null;

  const lookupInIndex = (index: SoftwatchIndex | null): SoftwatchMovieItem | null => {
    if (!index) return null;
    const directMovie = index.moviesById.get(cleanId);
    if (directMovie) return directMovie;
    const ep = index.episodeById.get(cleanId);
    if (!ep) return null;
    const epTitle = ep.title || ep.parentSeries.title;
    const epDesc = ep.description || ep.parentSeries.description;
    const epPoster = ep.thumbnail || ep.parentSeries.poster;
    const epUrl = ep.playingurl ?? ep.videoUrl ?? null;
    return {
      id: ep.id,
      ...(epTitle ? { title: epTitle } : {}),
      ...(epDesc ? { description: epDesc } : {}),
      ...(epPoster ? { poster: epPoster } : {}),
      ...(ep.parentSeries.backdrop ? { backdrop: ep.parentSeries.backdrop } : {}),
      releaseYear: ep.parentSeries.releaseYear ?? null,
      ...(ep.parentSeries.genres ? { genres: ep.parentSeries.genres } : {}),
      durationMinutes: ep.durationMinutes ?? null,
      ...(ep.parentSeries.translator ? { translator: ep.parentSeries.translator } : {}),
      ...(ep.parentSeries.quality ? { quality: ep.parentSeries.quality } : {}),
      videoUrl: epUrl,
      playingurl: epUrl,
    };
  };

  // 1. Instant 0ms lookup from already-warmed index (avoids extra network hop on every movie detail/watch load)
  let item: SoftwatchMovieItem | null = lookupInIndex(cachedIndex);
  if (item && normalizeBackupMediaUrl(item.playingurl ?? item.videoUrl, validateUrl)) {
    const playUrl = normalizeBackupMediaUrl(item.playingurl ?? item.videoUrl, validateUrl);
    const realGenres = extractRealSoftwatchGenres(item.genres);
    return {
      id: String(item.id),
      title: (item.title ?? "").trim(),
      description: item.description ?? null,
      image: item.poster || item.backdrop || null,
      vj: item.translator ?? null,
      quality: item.quality ?? "1080p",
      duration: item.durationMinutes ?? item.rawDuration ?? null,
      ...(item.size ? { size: item.size } : {}),
      playingurl: playUrl,
      category_name: realGenres[0] ?? null,
      ...(realGenres.length > 0 ? { genres: realGenres } : {}),
      ...(item.country?.trim() ? { country: item.country.trim() } : {}),
      release_year: item.releaseYear ?? null,
      type: "MOVIE",
      media_type: "MOVIE",
    };
  }

  // 2. If index is cold, check local snapshot immediately (<2ms) while refreshing live dashboard in background
  if (!item) {
    const fastIdx = await loadSoftwatchIndex({ preferInstantSnapshot: true });
    item = lookupInIndex(fastIdx);
  }

  // 3. Only hit live `/movie/:id` when item wasn't in the index or lacked a playable URL
  if (!item || !normalizeBackupMediaUrl(item.playingurl ?? item.videoUrl, validateUrl)) {
    try {
      const res = await fetch(
        `${SOFTWATCH_BACKUP_BASE_URL}/movie/${encodeURIComponent(cleanId)}`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            "User-Agent": "MovieStream/1.0 (+https://moviestream.app)",
          },
          signal: AbortSignal.timeout(BACKUP_TIMEOUT_MS),
        },
      );
      if (res.ok && (res.headers.get("content-type") ?? "").toLowerCase().includes("json")) {
        const parsed = (await res.json()) as SoftwatchMovieItem;
        if (parsed && typeof parsed === "object" && parsed.id) {
          item = item ? mergeSoftwatchMovie(item, parsed) : parsed;
        }
      }
    } catch {
      // Keep any index item found above
    }
  }

  if (!item) return null;

  const playUrl = normalizeBackupMediaUrl(item.playingurl ?? item.videoUrl, validateUrl);
  const realGenres = extractRealSoftwatchGenres(item.genres);
  return {
    id: String(item.id),
    title: (item.title ?? "").trim(),
    description: item.description ?? null,
    image: item.poster || item.backdrop || null,
    vj: item.translator ?? null,
    quality: item.quality ?? "1080p",
    duration: item.durationMinutes ?? item.rawDuration ?? null,
    ...(item.size ? { size: item.size } : {}),
    playingurl: playUrl,
    category_name: realGenres[0] ?? null,
    ...(realGenres.length > 0 ? { genres: realGenres } : {}),
    ...(item.country?.trim() ? { country: item.country.trim() } : {}),
    release_year: item.releaseYear ?? null,
    type: "MOVIE",
    media_type: "MOVIE",
  };
}

/** Fetches series detail & all episodes from SoftWatch index (instant when complete) or live `/series/:id`. */
export async function fetchSoftwatchBackupSeries(
  codeOrId: string,
  validateUrl: (u: string) => boolean,
): Promise<MunowatchSeriesDetail | null> {
  const cleanId = codeOrId.trim();
  if (!cleanId) return null;

  const index = await loadSoftwatchIndex({ preferInstantSnapshot: true });
  // Support both SoftWatch series IDs (e.g. "12639") and episode anchor IDs (e.g. "68025")
  const mappedSeriesId = index?.episodeToSeriesId.get(cleanId) ?? cleanId;
  const cachedSeries = index?.seriesById.get(mappedSeriesId) ?? null;

  const hasCompleteCachedEpisodes = Boolean(
    cachedSeries &&
      (cachedSeries.seasons ?? []).reduce((sum, s) => sum + (s.episodes?.length ?? 0), 0) > 1,
  );

  // Prefer live `/series/:id` so newly uploaded episodes surface immediately (short 2.5s budget when
  // a complete multi-episode fallback is already cached in our local index).
  try {
    const res = await fetch(
      `${SOFTWATCH_BACKUP_BASE_URL}/series/${encodeURIComponent(mappedSeriesId)}`,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "MovieStream/1.0 (+https://moviestream.app)",
        },
        signal: AbortSignal.timeout(hasCompleteCachedEpisodes ? 2_500 : BACKUP_TIMEOUT_MS),
      },
    );
    if (res.ok && (res.headers.get("content-type") ?? "").toLowerCase().includes("json")) {
      const parsed = (await res.json()) as SoftwatchSeriesItem;
      if (parsed && typeof parsed === "object" && (parsed.id || parsed.title)) {
        return mapSoftwatchSeriesToDetail(parsed, validateUrl);
      }
    }
  } catch {
    // Fall back to dashboard index / full catalog snapshot
  }

  if (!cachedSeries) return null;
  return mapSoftwatchSeriesToDetail(cachedSeries, validateUrl);
}

function findHealthyAlternateMovieInIndexes(params: {
  excludeId: string;
  excludeUrl?: string | null;
  title: string;
  vjName?: string | null;
  validateUrl: (u: string) => boolean;
}): { resolvedUrl: string; quality?: string | null; matchedId: string } | null {
  const normTarget = normalizeTitleForBackupMatch(params.title);
  if (!normTarget || normTarget.length < 2) return null;
  const normVj = normalizeVjForBackupMatch(params.vjName);

  const candidates: Array<{
    id: string;
    url: string;
    vj: string | null;
    quality: string | null;
    isBunnyCdn: boolean;
  }> = [];
  const seenIds = new Set<string>();

  for (const idx of [cachedIndex, getLocalSnapshotIndex()]) {
    if (!idx) continue;
    for (const m of idx.moviesById.values()) {
      const id = String(m.id ?? "").trim();
      if (!id || id === params.excludeId || seenIds.has(id)) continue;
      if (normalizeTitleForBackupMatch(m.title) !== normTarget) continue;
      const url = normalizeBackupMediaUrl(m.playingurl ?? m.videoUrl, params.validateUrl);
      if (!url || isKnownOfflineBackupMediaUrl(url)) continue;
      if (params.excludeUrl && url === params.excludeUrl) continue;
      seenIds.add(id);
      let isBunnyCdn = false;
      try {
        isBunnyCdn = new URL(url).hostname.toLowerCase().endsWith(".b-cdn.net");
      } catch {
        isBunnyCdn = false;
      }
      candidates.push({
        id,
        url,
        vj: m.translator ?? null,
        quality: m.quality ?? null,
        isBunnyCdn,
      });
    }
  }

  if (candidates.length === 0) return null;

  // Rank: exact VJ + BunnyCDN -> exact VJ -> BunnyCDN -> any healthy host
  candidates.sort((a, b) => {
    const aVj = normVj && normalizeVjForBackupMatch(a.vj) === normVj ? 1 : 0;
    const bVj = normVj && normalizeVjForBackupMatch(b.vj) === normVj ? 1 : 0;
    if (aVj !== bVj) return bVj - aVj;
    if (a.isBunnyCdn !== b.isBunnyCdn) return a.isBunnyCdn ? -1 : 1;
    return 0;
  });

  const best = candidates[0]!;
  return {
    resolvedUrl: best.url,
    quality: best.quality ?? "1080p",
    matchedId: best.id,
  };
}

/**
 * Synchronous 0ms lookup against the warm SoftWatch index and bundled local snapshot
 * (including automatic alternate-copy rescue when an indexed host is known offline).
 * Triggers a non-blocking background refresh when the live dashboard cache is cold or stale.
 */
export function lookupSoftwatchBackupStreamFast(
  contentId: string,
  validateUrl: (u: string) => boolean,
): {
  resolvedUrl: string;
  quality: string | null;
  title: string | null;
  sourceEndpoint: string;
} | null {
  const cleanId = contentId.trim();
  if (!cleanId) return null;

  const findInIndex = (index: SoftwatchIndex | null) => {
    if (!index) return null;
    const cachedMovie = index.moviesById.get(cleanId);
    const cachedMovieUrl = normalizeBackupMediaUrl(
      cachedMovie?.playingurl ?? cachedMovie?.videoUrl,
      validateUrl,
    );
    if (cachedMovieUrl) {
      return {
        resolvedUrl: cachedMovieUrl,
        quality: cachedMovie?.quality ?? "1080p",
        sourceEndpoint: "/softwatch/dashboard",
        title: cachedMovie?.title ?? null,
        vjName: cachedMovie?.translator ?? null,
        isMovie: true,
      };
    }
    const cachedEp = index.episodeById.get(cleanId);
    const cachedEpUrl = normalizeBackupMediaUrl(
      cachedEp?.playingurl ?? cachedEp?.videoUrl,
      validateUrl,
    );
    if (cachedEpUrl) {
      return {
        resolvedUrl: cachedEpUrl,
        quality: cachedEp?.parentSeries.quality ?? "1080p",
        sourceEndpoint: "/softwatch/dashboard",
        title: cachedEp?.parentSeries.title ?? null,
        vjName: cachedEp?.parentSeries.translator ?? null,
        isMovie: false,
      };
    }
    return null;
  };

  let indexHit = findInIndex(cachedIndex) ?? (cachedSnapshotIndex ? findInIndex(cachedSnapshotIndex) : null);
  if (!indexHit) {
    const fastEntry = getFastLocalStreamMap().get(cleanId);
    if (fastEntry) {
      const normalized = normalizeBackupMediaUrl(fastEntry.rawUrl, validateUrl);
      if (normalized) {
        indexHit = {
          resolvedUrl: normalized,
          quality: fastEntry.quality,
          sourceEndpoint: "/softwatch/dashboard",
          title: fastEntry.title,
          vjName: fastEntry.vjName,
          isMovie: fastEntry.isMovie,
        };
      }
    }
  }
  if (!indexHit) return null;

  const shouldRefresh =
    !isWorkersRuntime() &&
    (!cachedIndex || Date.now() - cachedIndex.loadedAt >= BACKUP_DASHBOARD_CACHE_TTL_MS);
  if (shouldRefresh) {
    void triggerLiveDashboardRefresh().catch(() => {});
  }

  if (!isKnownOfflineBackupMediaUrl(indexHit.resolvedUrl)) {
    return {
      resolvedUrl: indexHit.resolvedUrl,
      quality: indexHit.quality,
      title: indexHit.title,
      sourceEndpoint: indexHit.sourceEndpoint,
    };
  }

  if (indexHit.isMovie && indexHit.title) {
    const altRescue = findHealthyAlternateMovieInIndexes({
      excludeId: cleanId,
      excludeUrl: indexHit.resolvedUrl,
      title: indexHit.title,
      vjName: indexHit.vjName,
      validateUrl,
    });
    if (altRescue) {
      return {
        resolvedUrl: altRescue.resolvedUrl,
        quality: altRescue.quality ?? indexHit.quality ?? "1080p",
        title: indexHit.title,
        sourceEndpoint: "/softwatch/alt-host-rescue",
      };
    }
  }

  return null;
}

/** Resolves a playable CDN URL for a movie or episode ID via SoftWatch backup (instant index/snapshot, dead-host rescue, then `/movie/:id/play`). */
export async function resolveSoftwatchBackupPlayUrl(
  contentId: string,
  validateUrl: (u: string) => boolean,
  options?: { forceRefresh?: boolean },
): Promise<{
  resolvedUrl: string;
  quality?: string | null;
  sourceEndpoint: string;
} | null> {
  const cleanId = contentId.trim();
  if (!cleanId) return null;
  const forceRefresh = Boolean(options?.forceRefresh);

  if (!forceRefresh) {
    const fastHit = lookupSoftwatchBackupStreamFast(cleanId, validateUrl);
    if (fastHit) {
      return {
        resolvedUrl: fastHit.resolvedUrl,
        quality: fastHit.quality,
        sourceEndpoint: fastHit.sourceEndpoint,
      };
    }
  }

  const findInIndex = (index: SoftwatchIndex | null) => {
    if (!index) return null;
    const cachedMovie = index.moviesById.get(cleanId);
    const cachedMovieUrl = normalizeBackupMediaUrl(
      cachedMovie?.playingurl ?? cachedMovie?.videoUrl,
      validateUrl,
    );
    if (cachedMovieUrl) {
      return {
        resolvedUrl: cachedMovieUrl,
        quality: cachedMovie?.quality ?? "1080p",
        sourceEndpoint: "/softwatch/dashboard",
        title: cachedMovie?.title ?? null,
        vjName: cachedMovie?.translator ?? null,
        isMovie: true,
      };
    }
    const cachedEp = index.episodeById.get(cleanId);
    const cachedEpUrl = normalizeBackupMediaUrl(
      cachedEp?.playingurl ?? cachedEp?.videoUrl,
      validateUrl,
    );
    if (cachedEpUrl) {
      return {
        resolvedUrl: cachedEpUrl,
        quality: cachedEp?.parentSeries.quality ?? "1080p",
        sourceEndpoint: "/softwatch/dashboard",
        title: cachedEp?.parentSeries.title ?? null,
        vjName: cachedEp?.parentSeries.translator ?? null,
        isMovie: false,
      };
    }
    return null;
  };

  // 1. Instant lookup from warm index or local snapshot (used for offline-host or forceRefresh rescue)
  const indexHit = findInIndex(cachedIndex) ?? findInIndex(getLocalSnapshotIndex());
  const indexHitIsOffline = Boolean(indexHit && isKnownOfflineBackupMediaUrl(indexHit.resolvedUrl));

  if (indexHit && !indexHitIsOffline && !forceRefresh) {
    if (!isWorkersRuntime()) {
      if (cachedIndex && Date.now() - cachedIndex.loadedAt >= BACKUP_DASHBOARD_CACHE_TTL_MS) {
        void triggerLiveDashboardRefresh().catch(() => {});
      } else if (!cachedIndex) {
        void triggerLiveDashboardRefresh().catch(() => {});
      }
    }
    return {
      resolvedUrl: indexHit.resolvedUrl,
      quality: indexHit.quality,
      sourceEndpoint: indexHit.sourceEndpoint,
    };
  }

  // 1b. If the indexed movie points to a known offline host (503/NXDOMAIN) OR forceRefresh was triggered
  // after an upstream playback failure, immediately rescue using a healthy alternate copy of the same title.
  if (indexHit?.isMovie && indexHit.title) {
    const altRescue = findHealthyAlternateMovieInIndexes({
      excludeId: cleanId,
      excludeUrl: indexHit.resolvedUrl,
      title: indexHit.title,
      vjName: indexHit.vjName,
      validateUrl,
    });
    if (altRescue) {
      return {
        resolvedUrl: altRescue.resolvedUrl,
        quality: altRescue.quality ?? indexHit.quality ?? "1080p",
        sourceEndpoint: "/softwatch/alt-host-rescue",
      };
    }
  }

  // 2. Hit live SoftWatch `/movie/:id/play` directly (fast ~40ms 302 redirect to BunnyCDN MP4)
  try {
    const res = await fetch(
      `${SOFTWATCH_BACKUP_BASE_URL}/movie/${encodeURIComponent(cleanId)}/play`,
      {
        method: "GET",
        headers: {
          Accept: "application/json,video/*,*/*",
          "User-Agent": "MovieStream/1.0 (+https://moviestream.app)",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(2_500),
      },
    );
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      const normalized = normalizeBackupMediaUrl(loc, validateUrl);
      if (normalized && !isKnownOfflineBackupMediaUrl(normalized)) {
        return {
          resolvedUrl: normalized,
          quality: "1080p",
          sourceEndpoint: "/softwatch/movie/{id}/play",
        };
      }
    } else if (res.ok && (res.headers.get("content-type") ?? "").toLowerCase().includes("json")) {
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const raw =
        (typeof body?.["playingurl"] === "string" && body["playingurl"]) ||
        (typeof body?.["videoUrl"] === "string" && body["videoUrl"]) ||
        (typeof body?.["url"] === "string" && body["url"]) ||
        null;
      const normalized = normalizeBackupMediaUrl(raw, validateUrl);
      if (normalized && !isKnownOfflineBackupMediaUrl(normalized)) {
        return {
          resolvedUrl: normalized,
          quality: typeof body?.["quality"] === "string" ? body["quality"] : "1080p",
          sourceEndpoint: "/softwatch/movie/{id}/play",
        };
      }
    } else {
      await res.body?.cancel().catch(() => {});
    }
  } catch {
    // Fall through to /movie/:id
  }

  // 3. Fallback to SoftWatch `/movie/:id` metadata
  const detail = await fetchSoftwatchBackupMovie(cleanId, validateUrl);
  if (detail?.playingurl && !isKnownOfflineBackupMediaUrl(detail.playingurl)) {
    return {
      resolvedUrl: detail.playingurl,
      quality: detail.quality ?? "1080p",
      sourceEndpoint: "/softwatch/movie/{id}",
    };
  }

  // 4. If forceRefresh still couldn't find a newer URL but we have an indexed URL, return it as last resort
  if (indexHit) {
    return {
      resolvedUrl: indexHit.resolvedUrl,
      quality: indexHit.quality,
      sourceEndpoint: indexHit.sourceEndpoint,
    };
  }

  return null;
}

function normalizeTitleForBackupMatch(raw: string | null | undefined): string {
  return (raw ?? "")
    .toLowerCase()
    .replace(/\s*[([]\s*(?:19|20)\d{2}\s*[)\]]\s*/g, " ")
    .replace(/\b(?:vj|deejay|dj)\s+[a-z0-9._-]+\b/gi, " ")
    .replace(/\b(?:luganda\s+translated|translated\s+movie|full\s+movie)\b/gi, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeVjForBackupMatch(raw: string | null | undefined): string {
  return (raw ?? "")
    .toLowerCase()
    .replace(/\b(?:vj|deejay|dj)\b/gi, "")
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

function extractReleaseYearFromTitle(raw: string | null | undefined): string | null {
  const m = /\b((?:19|20)\d{2})\b/.exec(raw ?? "");
  return m?.[1] ?? null;
}

/**
 * Strict title-based rescue against SoftWatch when a database movie/episode holds a legacy MunoWatch ID
 * that is absent on SoftWatch by numeric ID. Requires an exact normalized title match (and matching year
 * when both titles specify one) to avoid mismatches.
 */
export async function resolveSoftwatchBackupPlayUrlByTitle(params: {
  title: string;
  vjName?: string | null;
  mediaType?: "movie" | "episode" | "series";
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  validateUrl: (u: string) => boolean;
}): Promise<{
  resolvedUrl: string;
  quality?: string | null;
  sourceEndpoint: string;
  matchedId: string;
} | null> {
  const cleanTitle = params.title.trim();
  const targetYear = extractReleaseYearFromTitle(cleanTitle);
  const searchQuery = cleanTitle
    .replace(/\s*[([]\s*(?:19|20)\d{2}\s*[)\]]\s*/g, " ")
    .replace(/\b(?:vj|deejay|dj)\s+[a-z0-9._-]+\b/gi, " ")
    .replace(/\b(?:luganda\s+translated|translated\s+movie|full\s+movie)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const normTarget = normalizeTitleForBackupMatch(cleanTitle);
  if (!normTarget || normTarget.length < 2) return null;

  const normTargetVj = normalizeVjForBackupMatch(params.vjName);
  const mediaType = params.mediaType ?? "movie";

  const pickBestMovie = (candidates: Array<{ id: string; title: string; vj?: string | null; playingurl?: string | null; quality?: string | null; year?: string | number | null }>) => {
    const exact = candidates.filter((c) => {
      if (normalizeTitleForBackupMatch(c.title) !== normTarget) return false;
      const candYear = c.year ? String(c.year).trim() : extractReleaseYearFromTitle(c.title);
      if (targetYear && candYear && targetYear !== candYear) return false;
      return true;
    });
    if (exact.length === 0) return null;
    const isHealthy = (c: { playingurl?: string | null }) => {
      const normalized = normalizeBackupMediaUrl(c.playingurl, params.validateUrl);
      return Boolean(normalized && !isKnownOfflineBackupMediaUrl(normalized));
    };
    const isBunnyCdn = (c: { playingurl?: string | null }) => {
      try {
        return new URL((c.playingurl ?? "").trim()).hostname.toLowerCase().endsWith(".b-cdn.net");
      } catch {
        return false;
      }
    };
    const healthy = exact.filter(isHealthy);
    const pool = healthy.length > 0 ? healthy : exact;
    if (normTargetVj) {
      const vjMatches = pool.filter((c) => normalizeVjForBackupMatch(c.vj) === normTargetVj);
      if (vjMatches.length > 0) {
        return vjMatches.find(isBunnyCdn) ?? vjMatches[0]!;
      }
    }
    return (
      pool.find(isBunnyCdn) ??
      pool.find((c) => Boolean(normalizeBackupMediaUrl(c.playingurl, params.validateUrl))) ??
      pool[0]!
    );
  };

  if (mediaType === "movie") {
    // 1. Check warm index + local snapshot instantly
    const idxCandidates: Array<{ id: string; title: string; vj?: string | null; playingurl?: string | null; quality?: string | null }> = [];
    for (const idx of [cachedIndex, getLocalSnapshotIndex()]) {
      if (!idx) continue;
      for (const m of idx.moviesById.values()) {
        idxCandidates.push({
          id: String(m.id),
          title: m.title ?? "",
          vj: m.translator ?? null,
          playingurl: m.playingurl ?? m.videoUrl ?? null,
          quality: m.quality ?? null,
        });
      }
    }
    const localMatch = pickBestMovie(idxCandidates);
    if (localMatch) {
      const directUrl = normalizeBackupMediaUrl(localMatch.playingurl, params.validateUrl);
      if (directUrl) {
        return {
          resolvedUrl: directUrl,
          quality: localMatch.quality ?? "1080p",
          sourceEndpoint: "/softwatch/title-match",
          matchedId: localMatch.id,
        };
      }
      const viaId = await resolveSoftwatchBackupPlayUrl(localMatch.id, params.validateUrl);
      if (viaId) {
        return { ...viaId, sourceEndpoint: "/softwatch/title-match", matchedId: localMatch.id };
      }
    }

    // 2. Query live SoftWatch search for the exact title
    const searchRes = await searchSoftwatchBackup(searchQuery || cleanTitle, "movie", params.validateUrl, {
      timeoutMs: 2_500,
    }).catch(() => null);
    const searchCandidates = (searchRes?.movies ?? []).map((m) => ({
      id: String(m.id ?? ""),
      title: m.title ?? "",
      vj: m.vj ?? null,
      playingurl: m.playingurl ?? null,
      quality: m.quality ?? null,
    }));
    const liveMatch = pickBestMovie(searchCandidates);
    if (!liveMatch?.id) return null;
    const directUrl = normalizeBackupMediaUrl(liveMatch.playingurl, params.validateUrl);
    if (directUrl) {
      return {
        resolvedUrl: directUrl,
        quality: liveMatch.quality ?? "1080p",
        sourceEndpoint: "/softwatch/search-match",
        matchedId: liveMatch.id,
      };
    }
    const viaId = await resolveSoftwatchBackupPlayUrl(liveMatch.id, params.validateUrl);
    if (viaId) {
      return { ...viaId, sourceEndpoint: "/softwatch/search-match", matchedId: liveMatch.id };
    }
    return null;
  }

  // Series / Episode title-based rescue
  const targetSeason = Math.max(1, Number(params.seasonNumber ?? 1) || 1);
  const targetEpisode = Math.max(1, Number(params.episodeNumber ?? 1) || 1);

  const pickBestSeriesId = (
    candidates: Array<{ id: string; title: string; vj?: string | null }>,
  ): string | null => {
    const exact = candidates.filter((c) => normalizeTitleForBackupMatch(c.title) === normTarget);
    if (exact.length === 0) return null;
    if (normTargetVj) {
      const vjMatch = exact.find((c) => normalizeVjForBackupMatch(c.vj) === normTargetVj);
      if (vjMatch) return vjMatch.id;
    }
    return exact[0]!.id;
  };

  let matchedSeriesId: string | null = null;
  const localSeries: Array<{ id: string; title: string; vj?: string | null }> = [];
  for (const idx of [cachedIndex, getLocalSnapshotIndex()]) {
    if (!idx) continue;
    for (const s of idx.seriesById.values()) {
      localSeries.push({ id: String(s.id), title: s.title ?? "", vj: s.translator ?? null });
    }
  }
  matchedSeriesId = pickBestSeriesId(localSeries);

  if (!matchedSeriesId) {
    const searchRes = await searchSoftwatchBackup(searchQuery || cleanTitle, "series", params.validateUrl, {
      timeoutMs: 2_500,
    }).catch(() => null);
    const liveSeries = (searchRes?.series ?? []).map((s) => ({
      id: String(s.series_code ?? s.seed_id ?? ""),
      title: s.title ?? "",
      vj: s.vj ?? null,
    }));
    matchedSeriesId = pickBestSeriesId(liveSeries);
  }
  if (!matchedSeriesId) return null;

  const detail = await fetchSoftwatchBackupSeries(matchedSeriesId, params.validateUrl);
  if (!detail) return null;
  const episodes: Array<{ id: string; season: number; episode: number; playingurl?: string | null }> = [];
  for (const season of detail.seasons ?? []) {
    const sNum = Number(season.season ?? season.season_number ?? 1) || 1;
    for (const ep of season.episodes ?? []) {
      const epId = String(ep.id ?? "").trim();
      if (!epId) continue;
      episodes.push({
        id: epId,
        season: Number(ep.season ?? ep.season_number ?? sNum) || sNum,
        episode: Number(ep.episode ?? ep.episode_number ?? 1) || 1,
        playingurl: ep.playingurl ?? ep.streamurl ?? null,
      });
    }
  }
  const targetEp = episodes.find(
    (e) => e.season === targetSeason && e.episode === targetEpisode,
  );
  if (!targetEp) return null;

  const directEpUrl = normalizeBackupMediaUrl(targetEp.playingurl, params.validateUrl);
  if (directEpUrl) {
    return {
      resolvedUrl: directEpUrl,
      quality: "1080p",
      sourceEndpoint: "/softwatch/series-title-match",
      matchedId: targetEp.id,
    };
  }
  const viaId = await resolveSoftwatchBackupPlayUrl(targetEp.id, params.validateUrl);
  if (viaId) {
    return { ...viaId, sourceEndpoint: "/softwatch/series-title-match", matchedId: targetEp.id };
  }
  return null;
}

export type SoftwatchResolvedEpisodeHit = {
  episodeId: string;
  seriesId: string;
  seriesTitle: string;
  title: string;
  seasonNumber: number;
  episodeNumber: number;
  playingurl: string | null;
  vj: string | null;
  posterUrl: string | null;
  durationMinutes: number | null;
};

const episodeUuidLookupCache = new WeakMap<SoftwatchIndex, Map<string, string>>();

function getEpisodeUuidMap(
  index: SoftwatchIndex,
  computeEpisodeUuid: (episodeId: string) => string,
): Map<string, string> {
  const existing = episodeUuidLookupCache.get(index);
  if (existing && existing.size >= index.episodeById.size) return existing;
  const map = new Map<string, string>();
  for (const epId of index.episodeById.keys()) {
    map.set(computeEpisodeUuid(epId), epId);
  }
  episodeUuidLookupCache.set(index, map);
  return map;
}

/**
 * Resolves any SoftWatch episode by its deterministic MovieStream episode UUID (or raw episode ID)
 * directly from the warm/full SoftWatch index in O(1) — works immediately on cold starts and after restarts
 * without requiring the parent `/series/$slug` page to have warmed this instance first.
 */
export async function lookupSoftwatchBackupEpisodeByUuid(
  episodeUuidOrId: string,
  computeEpisodeUuid: (episodeId: string) => string,
  validateUrl: (u: string) => boolean,
): Promise<SoftwatchResolvedEpisodeHit | null> {
  const cleanKey = episodeUuidOrId.trim();
  if (!cleanKey) return null;

  const index = cachedIndex ?? (await loadSoftwatchIndex({ preferInstantSnapshot: true }));
  if (!index) return null;

  const resolvedEpId =
    (index.episodeById.has(cleanKey) ? cleanKey : null) ??
    getEpisodeUuidMap(index, computeEpisodeUuid).get(cleanKey) ??
    null;

  if (!resolvedEpId) return null;
  const ep = index.episodeById.get(resolvedEpId);
  if (!ep) return null;

  const seriesId = String(ep.parentSeries.id ?? ep.seriesId ?? "").trim();
  const playingurl = normalizeBackupMediaUrl(ep.playingurl ?? ep.videoUrl, validateUrl);
  const seasonNumber = Math.max(1, Number(ep.seasonNumber ?? 1) || 1);
  const episodeNumber = Math.max(1, Number(ep.episodeNumber ?? 1) || 1);
  const rawDuration = Number(ep.durationMinutes ?? 0);

  return {
    episodeId: resolvedEpId,
    seriesId,
    seriesTitle: (ep.parentSeries.title ?? "").trim(),
    title: (ep.title ?? ep.parentSeries.title ?? `Episode ${episodeNumber}`).trim(),
    seasonNumber,
    episodeNumber,
    playingurl,
    vj: ep.parentSeries.translator ?? null,
    posterUrl: ep.thumbnail || ep.parentSeries.poster || ep.parentSeries.backdrop || null,
    durationMinutes: Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null,
  };
}

/**
 * Returns all indexed SoftWatch series with their complete inline seasons & episode lists
 * so background DB ingestion can upsert newly discovered multi-episode series without redundant HTTP calls.
 */
export async function getSoftwatchBackupAllSeriesDetails(
  validateUrl: (u: string) => boolean,
): Promise<MunowatchSeriesDetail[]> {
  const index = await loadSoftwatchIndex({ preferInstantSnapshot: true });
  if (!index) return [];
  const all = [...index.seriesById.values()].sort(
    (a, b) =>
      getSeriesEpisodeCount(b) - getSeriesEpisodeCount(a) ||
      String(a.title ?? "").localeCompare(String(b.title ?? "")),
  );
  return all.map((s) => mapSoftwatchSeriesToDetail(s, validateUrl));
}

export type SoftwatchMirrorCatalogEntry = {
  externalId: string;
  mediaType: "movie" | "episode";
  title: string;
  description: string | null;
  seriesId: string | null;
  seriesTitle: string | null;
  seriesDescription: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  seasonsCount: number | null;
  totalEpisodesCount: number | null;
  vjName: string | null;
  posterUrl: string | null;
  backdropUrl: string | null;
  releaseYear: string | number | null;
  genres: string[];
  durationMinutes: number | null;
  rawDuration: string | null;
  language: string | null;
  rating: number | null;
  quality: string | null;
  size: string | null;
  requiresVip: boolean | null;
  director: string | null;
  country: string | null;
  ageRating: string | null;
  trailerUrl: string | null;
  castMembers: string[];
  sourceUrl: string | null;
};

function parsePositiveNumber(val: unknown): number | null {
  if (typeof val === "number") return Number.isFinite(val) && val > 0 ? val : null;
  if (typeof val === "string") {
    const n = Number(val.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function cleanStringList(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Returns a deduplicated list of SoftWatch movies and series episodes along with all attached
 * metadata (description, genres, backdrop, duration, language, rating, quality, size, series info)
 * for the automatic Bunny Stream Mirror & full metadata ingestion pipeline.
 */
export async function getSoftwatchCatalogForMirror(
  validateUrl: (u: string) => boolean,
): Promise<SoftwatchMirrorCatalogEntry[]> {
  const index = await loadSoftwatchIndex({ preferInstantSnapshot: false });
  if (!index) return [];

  const entries: SoftwatchMirrorCatalogEntry[] = [];

  for (const movie of index.moviesById.values()) {
    const id = String(movie.id ?? "").trim();
    if (!id) continue;
    const durationMinutes = parsePositiveNumber(movie.durationMinutes);
    const rating = parsePositiveNumber(movie.rating);
    entries.push({
      externalId: id,
      mediaType: "movie",
      title: (movie.title ?? `Movie #${id}`).trim(),
      description: movie.description?.trim() || null,
      seriesId: null,
      seriesTitle: null,
      seriesDescription: null,
      seasonNumber: null,
      episodeNumber: null,
      seasonsCount: null,
      totalEpisodesCount: null,
      vjName: movie.translator?.trim() || null,
      posterUrl: movie.poster?.trim() || movie.backdrop?.trim() || null,
      backdropUrl: movie.backdrop?.trim() || movie.poster?.trim() || null,
      releaseYear: movie.releaseYear ?? null,
      genres: cleanStringList(movie.genres),
      durationMinutes: durationMinutes ? Math.round(durationMinutes) : null,
      rawDuration: movie.rawDuration?.trim() || null,
      language: movie.language?.trim() || null,
      rating,
      quality: movie.quality?.trim() || null,
      size: movie.size?.trim() || null,
      requiresVip: typeof movie.requiresVip === "boolean" ? movie.requiresVip : null,
      director: movie.director?.trim() || null,
      country: movie.country?.trim() || null,
      ageRating: movie.ageRating?.trim() || null,
      trailerUrl: movie.trailerUrl?.trim() || null,
      castMembers: cleanStringList(movie.cast),
      sourceUrl: normalizeBackupMediaUrl(movie.playingurl ?? movie.videoUrl, validateUrl),
    });
  }

  for (const ep of index.episodeById.values()) {
    const epId = String(ep.id ?? "").trim();
    if (!epId) continue;
    const seasonNumber = Math.max(1, Number(ep.seasonNumber ?? 1) || 1);
    const episodeNumber = Math.max(1, Number(ep.episodeNumber ?? 1) || 1);
    const seriesId = String(ep.parentSeries.id ?? ep.seriesId ?? "").trim() || null;
    const seriesTitle = (ep.parentSeries.title ?? "").trim() || null;
    const seriesDescription = ep.parentSeries.description?.trim() || null;
    const durationMinutes = parsePositiveNumber(ep.durationMinutes);
    const rating = parsePositiveNumber(ep.parentSeries.rating);
    entries.push({
      externalId: epId,
      mediaType: "episode",
      title: (ep.title ?? seriesTitle ?? `Episode ${episodeNumber}`).trim(),
      description: ep.description?.trim() || seriesDescription,
      seriesId,
      seriesTitle,
      seriesDescription,
      seasonNumber,
      episodeNumber,
      seasonsCount: parsePositiveNumber(ep.parentSeries.seasonsCount),
      totalEpisodesCount: parsePositiveNumber(ep.parentSeries.totalEpisodesCount),
      vjName: ep.parentSeries.translator?.trim() || null,
      posterUrl: ep.thumbnail?.trim() || ep.parentSeries.poster?.trim() || ep.parentSeries.backdrop?.trim() || null,
      backdropUrl: ep.parentSeries.backdrop?.trim() || ep.parentSeries.poster?.trim() || ep.thumbnail?.trim() || null,
      releaseYear: ep.parentSeries.releaseYear ?? null,
      genres: cleanStringList(ep.parentSeries.genres),
      durationMinutes: durationMinutes ? Math.round(durationMinutes) : null,
      rawDuration: ep.rawDuration?.trim() || null,
      language: ep.parentSeries.language?.trim() || null,
      rating,
      quality: ep.parentSeries.quality?.trim() || null,
      size: ep.size?.trim() || null,
      requiresVip:
        typeof ep.requiresVip === "boolean"
          ? ep.requiresVip
          : typeof ep.parentSeries.requiresVip === "boolean"
            ? ep.parentSeries.requiresVip
            : null,
      director: ep.parentSeries.director?.trim() || null,
      country: ep.parentSeries.country?.trim() || null,
      ageRating: ep.parentSeries.ageRating?.trim() || null,
      trailerUrl: ep.parentSeries.trailerUrl?.trim() || null,
      castMembers: cleanStringList(ep.parentSeries.cast),
      sourceUrl: normalizeBackupMediaUrl(ep.playingurl ?? ep.videoUrl, validateUrl),
    });
  }

  return entries;
}

/**
 * Fetches live detail metadata from SoftWatch `/movie/:id` or `/series/:id` when an item's
 * cached metadata is incomplete (e.g. missing description, genres, backdrop, or duration).
 */
export async function fetchSoftwatchLiveItemDetails(params: {
  externalId: string;
  mediaType: "movie" | "episode";
  seriesId?: string | null;
}): Promise<Partial<SoftwatchMirrorCatalogEntry> | null> {
  const targetId =
    params.mediaType === "episode" && params.seriesId?.trim()
      ? params.seriesId.trim()
      : params.externalId.trim();
  if (!targetId) return null;

  const endpoint =
    params.mediaType === "episode" && params.seriesId?.trim()
      ? `${SOFTWATCH_BACKUP_BASE_URL}/series/${encodeURIComponent(targetId)}`
      : `${SOFTWATCH_BACKUP_BASE_URL}/movie/${encodeURIComponent(targetId)}`;

  try {
    const res = await fetch(endpoint, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "MovieStream/1.0 (+https://moviestream.app)",
      },
      signal: AbortSignal.timeout(3_500),
    });
    if (!res.ok || !(res.headers.get("content-type") ?? "").toLowerCase().includes("json")) {
      return null;
    }

    if (params.mediaType === "episode" && params.seriesId?.trim()) {
      const series = (await res.json()) as SoftwatchSeriesItem;
      if (!series || typeof series !== "object") return null;
      let matchedEp: SoftwatchEpisodeItem | null = null;
      for (const s of series.seasons ?? []) {
        for (const ep of s.episodes ?? []) {
          if (String(ep.id ?? "").trim() === params.externalId.trim()) {
            matchedEp = ep;
            break;
          }
        }
        if (matchedEp) break;
      }
      const durationMinutes = parsePositiveNumber(matchedEp?.durationMinutes);
      return {
        description: matchedEp?.description?.trim() || series.description?.trim() || null,
        seriesDescription: series.description?.trim() || null,
        backdropUrl: series.backdrop?.trim() || series.poster?.trim() || null,
        posterUrl: matchedEp?.thumbnail?.trim() || series.poster?.trim() || series.backdrop?.trim() || null,
        releaseYear: series.releaseYear ?? null,
        genres: cleanStringList(series.genres),
        durationMinutes: durationMinutes ? Math.round(durationMinutes) : null,
        language: series.language?.trim() || null,
        vjName: series.translator?.trim() || null,
        rating: parsePositiveNumber(series.rating),
        quality: series.quality?.trim() || null,
        seasonsCount: parsePositiveNumber(series.seasonsCount),
        totalEpisodesCount: parsePositiveNumber(series.totalEpisodesCount),
        director: series.director?.trim() || null,
        country: series.country?.trim() || null,
        ageRating: series.ageRating?.trim() || null,
        trailerUrl: series.trailerUrl?.trim() || null,
        castMembers: cleanStringList(series.cast),
      };
    }

    const movie = (await res.json()) as SoftwatchMovieItem;
    if (!movie || typeof movie !== "object") return null;
    const durationMinutes = parsePositiveNumber(movie.durationMinutes);
    return {
      description: movie.description?.trim() || null,
      posterUrl: movie.poster?.trim() || movie.backdrop?.trim() || null,
      backdropUrl: movie.backdrop?.trim() || movie.poster?.trim() || null,
      releaseYear: movie.releaseYear ?? null,
      genres: cleanStringList(movie.genres),
      durationMinutes: durationMinutes ? Math.round(durationMinutes) : null,
      rawDuration: movie.rawDuration?.trim() || null,
      language: movie.language?.trim() || null,
      vjName: movie.translator?.trim() || null,
      rating: parsePositiveNumber(movie.rating),
      quality: movie.quality?.trim() || null,
      size: movie.size?.trim() || null,
      requiresVip: typeof movie.requiresVip === "boolean" ? movie.requiresVip : null,
      director: movie.director?.trim() || null,
      country: movie.country?.trim() || null,
      ageRating: movie.ageRating?.trim() || null,
      trailerUrl: movie.trailerUrl?.trim() || null,
      castMembers: cleanStringList(movie.cast),
    };
  } catch {
    return null;
  }
}

/** Test-only reset helper. */
export function resetSoftwatchBackupForTests(): void {
  cachedIndex = null;
  cachedSnapshotIndex = null;
  cachedFastLocalStreamMap = null;
  cachedFullIndexPayload = undefined;
  inFlightDashboardLoad = null;
  inFlightFullCatalogRefresh = null;
  lastSearchLiveFailAt = 0;
  lastFullCatalogLiveRefreshAt = 0;
}
