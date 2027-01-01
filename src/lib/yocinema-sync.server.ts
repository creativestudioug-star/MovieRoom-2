// Server-only YOCINEMA catalogue synchronization service.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { EXTERNAL_MOVIE_APIS_DISCONNECTED } from "./catalog";
import {
  getEpisodes,
  getFacets,
  getMovie,
  getYocinemaTelemetry,
  listMovies,
  normaliseDurationMinutes,
  recordYocinemaSyncDuration,
  toProxyImageUrl,
  YocinemaApiError,
  yocinemaBaseUrl,
  yocinemaConfigured,
  type YocinemaCastItem,
  type YocinemaEpisode,
  type YocinemaMovie,
} from "./yocinema.server";

import { auditSupabaseEnvConfig } from "./supabase-diagnostics.server";
import { resolveServerSupabaseConfig } from "./supabase-url.server";

export type SchemaCheckResult = {
  ready: boolean;
  error: string | null;
  credentialError?: string | null;
  checkedTables: string[];
  missingTables: Array<{ table: string; error: string }>;
};

export type SyncResult = {
  logId: string;
  status: "success" | "partial" | "failed";
  moviesSynced: number;
  seriesSynced: number;
  seasonsSynced: number;
  episodesSynced: number;
  newlyAdded: number;
  durationMs?: number;
  pagesExpected?: number;
  pagesCompleted?: number;
  pagesFailed?: number;
  errors: string[];
};

export type PurgeAndResyncResult = {
  ok: boolean;
  status: "started" | "success" | "partial" | "failed";
  deletedMovies: number;
  deletedSeries: number;
  logId: string;
  syncResult?: SyncResult;
  errors: string[];
};

const REQUIRED_SCHEMA_PROBES = [
  { table: "movies", columns: "id, yocinema_id, yocinema_synced_at, updated_at" },
  { table: "series", columns: "id, yocinema_id, yocinema_synced_at, updated_at" },
  { table: "seasons", columns: "id, series_id, season_number, yocinema_season_id, updated_at" },
  { table: "episodes", columns: "id, series_id, season_id, yocinema_episode_id, yocinema_synced_at, updated_at" },
  { table: "genres", columns: "id, name, slug, created_at" },
  { table: "categories", columns: "id, name, slug, created_at" },
  { table: "movie_genres", columns: "movie_id, genre_id" },
  { table: "movie_categories", columns: "movie_id, category_id" },
  { table: "media_sources", columns: "id, movie_id, episode_id, yocinema_movie_id, updated_at" },
  { table: "subscription_plans", columns: "id, code, price_ugx" },
  { table: "yocinema_sync_logs", columns: "id, seasons_synced, created_at" },
  { table: "yocinema_error_logs", columns: "id, sync_log_id, endpoint, occurred_at" },
  { table: "yocinema_api_config", columns: "id, base_url, sync_enabled, last_sync_at" },
] as const;

let activeSync: Promise<SyncResult> | null = null;
let activePurge = false;
let schedulerStarted = false;

export function isYocinemaSyncRunning(): boolean {
  return activeSync !== null || activePurge;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SYNC_PAGE_CONCURRENCY = 4;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= items.length) return;
        await worker(items[idx]!);
      }
    }),
  );
}

async function fetchAllRowsPaginated<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  pageSize = 1000,
): Promise<T[]> {
  const out: T[] = [];
  let offset = 0;
  while (true) {
    const { data, error } = await fetchPage(offset, offset + pageSize - 1);
    if (error) throw new Error(error.message);
    const batch = data ?? [];
    out.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }
  return out;
}

async function deleteYocinemaRowsInBatches(
  supabaseAdmin: SupabaseClient<Database>,
  table: "movies" | "series",
): Promise<number> {
  let totalDeleted = 0;
  const selectBatchSize = 500;
  const deleteChunkSize = 200;

  while (true) {
    const { data, error } = await supabaseAdmin
      .from(table)
      .select("id")
      .not("yocinema_id", "is", null)
      .neq("yocinema_id", "")
      .limit(selectBatchSize);
    if (error) {
      throw new Error(`Failed to read ${table} for deletion: ${error.message}`);
    }
    const ids = (data ?? []).map((row) => row.id).filter(Boolean);
    if (ids.length === 0) break;

    for (let i = 0; i < ids.length; i += deleteChunkSize) {
      const chunk = ids.slice(i, i + deleteChunkSize);
      const { error: delErr } = await supabaseAdmin
        .from(table)
        .delete()
        .in("id", chunk)
        .not("yocinema_id", "is", null)
        .neq("yocinema_id", "");
      if (delErr) {
        throw new Error(`Failed to delete ${table} batch: ${delErr.message}`);
      }
      totalDeleted += chunk.length;
    }

    if (ids.length < selectBatchSize) break;
  }

  return totalDeleted;
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "title"
  );
}

function parseYear(releaseDate?: string): number {
  if (!releaseDate) return new Date().getFullYear();
  const y = new Date(releaseDate).getUTCFullYear();
  return Number.isFinite(y) && y > 1900 ? y : new Date().getFullYear();
}

function parseGenres(raw?: string | string[]): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : raw.split(",");
  return list.map((g) => g.trim()).filter(Boolean);
}

function normaliseCast(cast?: YocinemaCastItem[]) {
  return (cast ?? []).map((c, idx) => ({
    name: c.name,
    role: c.role ?? "cast",
    character: c.character ?? "",
    castId: c.castId ?? "",
    avatarUrl: c.avatarUrl ? toProxyImageUrl(c.avatarUrl) : "",
    index: idx,
  }));
}

function normaliseCrew(crew?: YocinemaMovie["crew"]) {
  const mapList = (list?: YocinemaCastItem[]) =>
    (list ?? []).map((c) => ({
      name: c.name,
      role: c.role ?? "",
      castId: c.castId ?? "",
      avatarUrl: c.avatarUrl ? toProxyImageUrl(c.avatarUrl) : "",
    }));
  return {
    directors: mapList(crew?.directors),
    writers: mapList(crew?.writers),
    producers: mapList(crew?.producers),
  };
}

function collectEpisodes(detail: YocinemaMovie, fallbackList?: YocinemaEpisode[]): YocinemaEpisode[] {
  const out: YocinemaEpisode[] = [];
  if (Array.isArray(detail.seasons) && detail.seasons.length > 0) {
    for (const s of detail.seasons) {
      for (const ep of s.episodes ?? []) {
        out.push({ ...ep, season: ep.season ?? ep.seasonNumber ?? s.seasonNumber });
      }
    }
  } else if (Array.isArray(detail.episodes) && detail.episodes.length > 0) {
    out.push(...detail.episodes);
  } else if (fallbackList && fallbackList.length > 0) {
    out.push(...fallbackList);
  }
  return out;
}

/**
 * Verifies every required MovieStream + YOCINEMA table and integration column exists
 * in PostgreSQL before any sync or write operation is attempted.
 */
export async function verifyYocinemaDatabaseSchema(
  supabaseAdmin: SupabaseClient<Database>,
): Promise<SchemaCheckResult> {
  const envAudit = auditSupabaseEnvConfig();
  const keyMismatchIssue = envAudit.issues.find(
    (i) => i.includes("Project mismatch") || i.includes("SUPABASE_SERVICE_ROLE_KEY"),
  );
  if (envAudit.mode === "supabase" && keyMismatchIssue) {
    return {
      ready: false,
      error: keyMismatchIssue,
      credentialError: keyMismatchIssue,
      checkedTables: [],
      missingTables: [],
    };
  }

  const results = await Promise.all(
    REQUIRED_SCHEMA_PROBES.map(async (probe) => {
      try {
        const res = await supabaseAdmin
          .from(probe.table)
          .select(probe.columns, { head: true, count: "exact" });
        return {
          table: probe.table,
          error: res.error ? res.error.message : null,
        };
      } catch (err) {
        return {
          table: probe.table,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );

  const authFailure = results.find(
    (r) =>
      r.error &&
      (r.error.toLowerCase().includes("invalid api key") ||
        r.error.toLowerCase().includes("jwt") ||
        r.error.toLowerCase().includes("unauthorized")),
  );
  if (authFailure?.error) {
    const credMsg = `Supabase service-role authentication failed (${authFailure.error}). Verify SUPABASE_SERVICE_ROLE_KEY belongs to project ${envAudit.resolvedProjectRef ?? envAudit.projectId ?? "active"}.`;
    return {
      ready: false,
      error: credMsg,
      credentialError: credMsg,
      checkedTables: REQUIRED_SCHEMA_PROBES.map((p) => p.table),
      missingTables: [],
    };
  }

  const missingTables = results
    .filter((r): r is { table: (typeof REQUIRED_SCHEMA_PROBES)[number]["table"]; error: string } => !!r.error)
    .map((r) => ({ table: r.table, error: r.error }));

  return {
    ready: missingTables.length === 0,
    error: missingTables[0] ? `${missingTables[0].table}: ${missingTables[0].error}` : null,
    credentialError: null,
    checkedTables: REQUIRED_SCHEMA_PROBES.map((p) => p.table),
    missingTables,
  };
}

async function logPersistentError(
  supabaseAdmin: SupabaseClient<Database>,
  params: {
    syncLogId: string | null;
    endpoint: string;
    error: unknown;
    context?: Record<string, string | number | boolean | null>;
  },
) {
  const message = params.error instanceof Error ? params.error.message : String(params.error);
  const httpStatus = params.error instanceof YocinemaApiError ? params.error.status : null;
  const endpoint =
    params.error instanceof YocinemaApiError && params.error.endpoint ? params.error.endpoint : params.endpoint;
  try {
    await supabaseAdmin.from("yocinema_error_logs").insert({
      sync_log_id: params.syncLogId,
      endpoint,
      http_status: httpStatus,
      error_code: params.error instanceof YocinemaApiError ? `HTTP_${params.error.status}` : "SYNC_ERROR",
      message,
      context: params.context ?? {},
      occurred_at: new Date().toISOString(),
    });
  } catch {
    // Do not break sync flow if error-log persistence itself fails
  }
}

async function updateApiConfigAfterSync(
  supabaseAdmin: SupabaseClient<Database>,
  status: SyncResult["status"],
  finishedAt: string,
) {
  const telemetry = getYocinemaTelemetry();
  try {
    await supabaseAdmin.from("yocinema_api_config").upsert(
      {
        id: "default",
        provider: "yocinema",
        base_url: yocinemaBaseUrl(),
        rate_limit_max: telemetry.rateLimit.limit,
        rate_limit_remaining: telemetry.rateLimit.remaining,
        rate_limit_updated_at: telemetry.rateLimit.updatedAt,
        last_sync_at: finishedAt,
        last_sync_status: status,
        updated_at: finishedAt,
      },
      { onConflict: "id" },
    );
  } catch {
    // Ignore config update errors cleanly
  }
}

export async function syncYocinemaCatalog(opts: {
  triggerType?: "manual" | "scheduled";
  maxPages?: number;
  mode?: "incremental" | "full";
  staleAfterHours?: number;
} = {}): Promise<SyncResult> {
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED) {
    return {
      logId: "",
      status: "failed",
      moviesSynced: 0,
      seriesSynced: 0,
      seasonsSynced: 0,
      episodesSynced: 0,
      newlyAdded: 0,
      errors: ["YoCinema movie API is disconnected."],
    };
  }
  if (activeSync) return activeSync;

  const run = (async (): Promise<SyncResult> => {
    const triggerType = opts.triggerType ?? "manual";
    const syncMode = opts.mode ?? "incremental";
    const staleAfterMs = (opts.staleAfterHours ?? 24) * 60 * 60 * 1000;
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { invalidateCatalogCache } = await import("./cache.server");

    // 0. Guard: verify PostgreSQL service-role config and required tables BEFORE any writes or sync calls
    const sbConfig = resolveServerSupabaseConfig();
    if (sbConfig.url && !sbConfig.serviceRoleKey) {
      return {
        logId: "",
        status: "failed",
        moviesSynced: 0,
        seriesSynced: 0,
        seasonsSynced: 0,
        episodesSynced: 0,
        newlyAdded: 0,
        errors: [
          "SUPABASE_SERVICE_ROLE_KEY is missing in server environment secrets. Database sync aborted.",
        ],
      };
    }

    const schema = await verifyYocinemaDatabaseSchema(supabaseAdmin);
    if (!schema.ready) {
      return {
        logId: "",
        status: "failed",
        moviesSynced: 0,
        seriesSynced: 0,
        seasonsSynced: 0,
        episodesSynced: 0,
        newlyAdded: 0,
        errors: [
          schema.credentialError
            ? `${schema.credentialError} Synchronization aborted.`
            : `Database schema is not initialized (${schema.error}). Apply drizzle/migrations/0003_yocinema_integration.sql before running movie synchronization.`,
        ],
      };
    }

    const { data: logRow } = await supabaseAdmin
      .from("yocinema_sync_logs")
      .insert({
        status: "running",
        trigger_type: triggerType,
        movies_synced: 0,
        series_synced: 0,
        seasons_synced: 0,
        episodes_synced: 0,
        newly_added: 0,
        errors: [],
      })
      .select("id")
      .single();
    const logId = logRow?.id ?? crypto.randomUUID();

    if (!yocinemaConfigured()) {
      const msg = "YOCINEMA_API_KEY is not configured in server environment secrets.";
      const finishedAt = new Date().toISOString();
      await logPersistentError(supabaseAdmin, {
        syncLogId: logId,
        endpoint: "config",
        error: new YocinemaApiError(msg, 401, "config"),
        context: { triggerType },
      });
      await supabaseAdmin
        .from("yocinema_sync_logs")
        .update({
          finished_at: finishedAt,
          status: "failed",
          errors: [msg],
          last_error: msg,
        })
        .eq("id", logId);
      await updateApiConfigAfterSync(supabaseAdmin, "failed", finishedAt);
      return {
        logId,
        status: "failed",
        moviesSynced: 0,
        seriesSynced: 0,
        seasonsSynced: 0,
        episodesSynced: 0,
        newlyAdded: 0,
        errors: [msg],
      };
    }

    const syncStartedAt = Date.now();
    const errors: string[] = [];
    let moviesSynced = 0;
    let seriesSynced = 0;
    let seasonsSynced = 0;
    let episodesSynced = 0;
    let newlyAdded = 0;
    let pagesExpected = 1;
    let pagesCompleted = 0;
    let pagesFailed = 0;

    try {
      // 1. Pre-load existing genres, categories, movies, and series in parallel (paginated beyond 1000 rows)
      const [existingGenresRes, existingCatsRes, existingMoviesList, existingSeriesList] =
        await Promise.all([
          supabaseAdmin.from("genres").select("id, name, slug"),
          supabaseAdmin.from("categories").select("id, slug"),
          fetchAllRowsPaginated((from, to) =>
            supabaseAdmin
              .from("movies")
              .select(
                "id, slug, title, description, rating, vj_name, view_count, is_featured, yocinema_id, yocinema_synced_at",
              )
              .not("yocinema_id", "is", null)
              .range(from, to),
          ),
          fetchAllRowsPaginated((from, to) =>
            supabaseAdmin
              .from("series")
              .select(
                "id, slug, title, description, rating, vj_name, is_featured, yocinema_id, yocinema_synced_at",
              )
              .not("yocinema_id", "is", null)
              .range(from, to),
          ),
        ]);

      const genreMap = new Map<string, string>();
      for (const g of existingGenresRes.data ?? []) genreMap.set(g.slug, g.id);

      const categoryMap = new Map<string, string>();
      for (const c of existingCatsRes.data ?? []) categoryMap.set(c.slug, c.id);

      const existingMoviesByYoId = new Map(
        existingMoviesList
          .filter((m) => !!m.yocinema_id)
          .map((m) => [m.yocinema_id!, m]),
      );
      const existingSeriesByYoId = new Map(
        existingSeriesList
          .filter((s) => !!s.yocinema_id)
          .map((s) => [s.yocinema_id!, s]),
      );

      const pendingGenres = new Map<string, Promise<string | null>>();
      const ensureGenre = async (name: string): Promise<string | null> => {
        const slug = slugify(name);
        if (genreMap.has(slug)) return genreMap.get(slug)!;
        const inflight = pendingGenres.get(slug);
        if (inflight) return inflight;
        const promise = (async () => {
          const { data: inserted } = await supabaseAdmin
            .from("genres")
            .upsert({ name, slug }, { onConflict: "slug" })
            .select("id")
            .single();
          if (inserted?.id) {
            genreMap.set(slug, inserted.id);
            return inserted.id;
          }
          return null;
        })().finally(() => {
          pendingGenres.delete(slug);
        });
        pendingGenres.set(slug, promise);
        return promise;
      };

      try {
        const facets = await getFacets();
        for (const g of facets.genres ?? []) await ensureGenre(g);
      } catch (e) {
        const msg = `Facets fetch warning: ${e instanceof Error ? e.message : String(e)}`;
        errors.push(msg);
        await logPersistentError(supabaseAdmin, {
          syncLogId: logId,
          endpoint: "/movies/facets",
          error: e,
        });
      }

      const africanCountries = new Set([
        "uganda",
        "nigeria",
        "kenya",
        "south africa",
        "ghana",
        "tanzania",
        "rwanda",
        "egypt",
        "ethiopia",
        "morocco",
      ]);

      const isUnchangedAndFresh = (
        existing:
          | {
              title: string;
              description?: string | null;
              rating: number;
              vj_name: string | null;
              yocinema_synced_at: string | null;
            }
          | undefined,
        summary: YocinemaMovie,
      ): boolean => {
        if (syncMode === "full" || !existing || !existing.yocinema_synced_at) return false;
        // Self-heal items whose detail fetch previously timed out and fell back to summary
        if (!(existing.description ?? "").trim()) return false;
        const syncedMs = Date.parse(existing.yocinema_synced_at);
        if (!Number.isFinite(syncedMs) || Date.now() - syncedMs > staleAfterMs) return false;
        const sameTitle = existing.title === (summary.title || existing.title);
        const summaryRating = Number(summary.imdbRating ?? existing.rating);
        const sameRating = !Number.isFinite(summaryRating) || Math.abs(Number(existing.rating) - summaryRating) < 0.05;
        const sameVj = (existing.vj_name ?? "") === (summary.vjName ?? existing.vj_name ?? "");
        return sameTitle && sameRating && sameVj;
      };

      // 2. Walk catalogue pages using concurrent page batches (page 1 discovers totalPages,
      // then subsequent batches fetch concurrently without ever deleting existing records on partial failures).
      const maxPages = opts.maxPages ?? 50;
      const SYNC_LIST_BATCH_SIZE = 3;
      let consecutiveSkippedPages = 0;

      const firstPage = await listMovies({ page: 1, limit: 100, sort: "latest", bypassCache: true });
      const discoveredTotalPages = Math.max(1, Number(firstPage.pagination?.totalPages ?? 1) || 1);
      pagesExpected = Math.min(discoveredTotalPages, maxPages);

      const processPageItems = async (currentPage: number, items: YocinemaMovie[]): Promise<number> => {
        let updatedOnPage = 0;
        await runWithConcurrency(items, SYNC_PAGE_CONCURRENCY, async (summary) => {
          try {
            const existingPrecheck =
              summary.type === "series"
                ? existingSeriesByYoId.get(summary._id)
                : existingMoviesByYoId.get(summary._id);

            if (isUnchangedAndFresh(existingPrecheck, summary)) {
              return;
            }
            updatedOnPage++;

            // Respect rate limits gently
            await sleep(25);
            let usedSummaryFallback = false;
            const rawDetail = await getMovie(summary._id).catch(() => {
              usedSummaryFallback = true;
              return summary;
            });
            const detailIdMismatch =
              Boolean(rawDetail?._id) &&
              String(rawDetail._id).trim() !== String(summary._id).trim();
            if (detailIdMismatch) {
              usedSummaryFallback = true;
              errors.push(
                `YoCinema detail ID mismatch: requested ${summary._id}, received ${String(rawDetail._id)}`,
              );
            }
            const detail = detailIdMismatch ? summary : rawDetail;
            const isSeries = (detail.type ?? summary.type) === "series";
            const nowIso = new Date().toISOString();
            const genresList = parseGenres(detail.genre ?? summary.genre);
            const castList = normaliseCast(detail.cast);
            const crewObj = normaliseCrew(detail.crew);
            const directorName =
              crewObj.directors[0]?.name ||
              castList.find((c) => c.role === "director")?.name ||
              "";
            const coverProxy = toProxyImageUrl(
              detail.cover || summary.cover || `${yocinemaBaseUrl()}/movies/${summary._id}/cover`,
            );
            const heroProxy = toProxyImageUrl(
              detail.heroImage || detail.stills || detail.cover || summary.cover,
            );
            const stillsProxy = toProxyImageUrl(detail.stills);

            if (!isSeries) {
              const existingMovie = existingMoviesByYoId.get(summary._id) ?? null;
              const isNewlyInserted = !existingMovie?.id;

              const isFeatured =
                (Number(detail.trendingRank ?? 0) || 0) > 0 ||
                (moviesSynced < 3 && (Number(detail.imdbRating ?? summary.imdbRating ?? 0) || 0) >= 7.5);
              const movieFields = {
                title: detail.title || summary.title,
                description:
                  detail.description?.trim() || existingMovie?.description?.trim() || "",
                release_year: parseYear(detail.releaseDate ?? summary.releaseDate),
                duration_minutes: normaliseDurationMinutes(detail.duration ?? summary.duration),
                rating: Number(detail.imdbRating ?? summary.imdbRating ?? 7.0) || 7.0,
                imdb_rating_count: Number(detail.imdbRatingCount ?? 0) || 0,
                country: detail.country ?? summary.country ?? "",
                vj_name: detail.vjName ?? summary.vjName ?? "",
                ...(!usedSummaryFallback || !existingMovie
                  ? {
                      cast_members: castList
                        .filter((c) => c.role === "cast" || !c.role)
                        .map((c) => c.name),
                      cast_details: castList,
                      crew: crewObj,
                      director: directorName,
                    }
                  : {}),
                poster_url: coverProxy,
                backdrop_url: heroProxy || coverProxy,
                stills_url: stillsProxy,
                trailer_url: detail.trailerUrl ?? "",
                qualities: ["720p", "1080p"],
                is_featured: isFeatured,
                published: true,
                yocinema_id: summary._id,
                yocinema_synced_at: nowIso,
                updated_at: nowIso,
              };

              let movieId = existingMovie?.id;
              if (movieId) {
                const { error: updErr } = await supabaseAdmin
                  .from("movies")
                  .update(movieFields)
                  .eq("id", movieId);
                if (updErr) throw updErr;
              } else {
                const slug = `${slugify(movieFields.title)}-${summary._id.slice(-6)}`;
                const { data: inserted, error: insErr } = await supabaseAdmin
                  .from("movies")
                  .insert({ ...movieFields, slug, view_count: 0 })
                  .select("id")
                  .single();
                if (insErr) throw insErr;
                movieId = inserted.id;
                newlyAdded++;
              }

              // Sync genres
              if (movieId && genresList.length > 0) {
                const genreIds: string[] = [];
                for (const gName of genresList) {
                  const gid = await ensureGenre(gName);
                  if (gid && !genreIds.includes(gid)) genreIds.push(gid);
                }
                if (genreIds.length > 0) {
                  if (!isNewlyInserted) {
                    await supabaseAdmin.from("movie_genres").delete().eq("movie_id", movieId);
                  }
                  await supabaseAdmin
                    .from("movie_genres")
                    .insert(genreIds.map((genre_id) => ({ movie_id: movieId!, genre_id })));
                }
              }

              // Sync categories
              if (movieId) {
                const catIds: string[] = [];
                const countryLower = movieFields.country.toLowerCase();
                if (
                  ((Number(detail.trendingRank ?? 0) || 0) > 0 || moviesSynced < 12) &&
                  categoryMap.has("trending")
                ) {
                  catIds.push(categoryMap.get("trending")!);
                }
                if (
                  Array.from(africanCountries).some((c) => countryLower.includes(c)) &&
                  categoryMap.has("african")
                ) {
                  catIds.push(categoryMap.get("african")!);
                }
                if (movieFields.rating >= 7.8 && categoryMap.has("staff-picks")) {
                  catIds.push(categoryMap.get("staff-picks")!);
                }
                if (catIds.length > 0) {
                  if (!isNewlyInserted) {
                    await supabaseAdmin.from("movie_categories").delete().eq("movie_id", movieId);
                  }
                  await supabaseAdmin
                    .from("movie_categories")
                    .insert(catIds.map((category_id) => ({ movie_id: movieId!, category_id })));
                }
              }

              // Sync media_source reference without ever overwriting a configured Bunny Stream source
              if (movieId) {
                const srcPayload = {
                  yocinema_movie_id: summary._id,
                  video_url:
                    detail.streamUrl ?? `${yocinemaBaseUrl()}/movies/${summary._id}/play?type=translated`,
                  updated_at: nowIso,
                };
                if (isNewlyInserted) {
                  await supabaseAdmin.from("media_sources").insert({ movie_id: movieId, ...srcPayload });
                } else {
                  const { data: existingSrc } = await supabaseAdmin
                    .from("media_sources")
                    .select("id, bunny_video_id, video_url")
                    .eq("movie_id", movieId)
                    .maybeSingle();
                  const hasBunnySource = Boolean(
                    existingSrc?.bunny_video_id ||
                      (existingSrc?.video_url &&
                        /(?:player|iframe)\.mediadelivery\.net\/(?:embed|play)\/|\.b-cdn\.net\//i.test(
                          existingSrc.video_url,
                        )),
                  );
                  if (existingSrc) {
                    if (!hasBunnySource) {
                      await supabaseAdmin
                        .from("media_sources")
                        .update(srcPayload)
                        .eq("id", existingSrc.id);
                    }
                  } else {
                    await supabaseAdmin.from("media_sources").insert({ movie_id: movieId, ...srcPayload });
                  }
                }
              }
              moviesSynced++;
            } else {
              // Series
              const existingSeries = existingSeriesByYoId.get(summary._id) ?? null;

              const seriesFields = {
                title: detail.title || summary.title,
                description:
                  detail.description?.trim() || existingSeries?.description?.trim() || "",
                release_year: parseYear(detail.releaseDate ?? summary.releaseDate),
                rating: Number(detail.imdbRating ?? summary.imdbRating ?? 7.0) || 7.0,
                imdb_rating_count: Number(detail.imdbRatingCount ?? 0) || 0,
                country: detail.country ?? "",
                vj_name: detail.vjName ?? summary.vjName ?? "",
                genre: genresList[0] ?? "Drama",
                ...(!usedSummaryFallback || !existingSeries
                  ? {
                      cast_members: castList
                        .filter((c) => c.role === "cast" || !c.role)
                        .map((c) => c.name),
                      cast_details: castList,
                      crew: crewObj,
                    }
                  : {}),
                poster_url: coverProxy,
                backdrop_url: heroProxy || coverProxy,
                published: true,
                yocinema_id: summary._id,
                yocinema_synced_at: nowIso,
                updated_at: nowIso,
              };

              let seriesId = existingSeries?.id;
              if (seriesId) {
                await supabaseAdmin.from("series").update(seriesFields).eq("id", seriesId);
              } else {
                const slug = `${slugify(seriesFields.title)}-${summary._id.slice(-6)}`;
                const { data: inserted, error: insErr } = await supabaseAdmin
                  .from("series")
                  .insert({ ...seriesFields, slug, is_featured: false })
                  .select("id")
                  .single();
                if (insErr) throw insErr;
                seriesId = inserted.id;
                newlyAdded++;
              }

              // Fetch/sync seasons & episodes
              let rawEps = collectEpisodes(detail);
              if (rawEps.length === 0) {
                const epRes = await getEpisodes(summary._id).catch(() => ({ episodes: [] }));
                rawEps = epRes.episodes ?? [];
              }

              if (seriesId) {
                const seasonNumbers = new Set<number>();
                for (const s of detail.seasons ?? []) {
                  const sn = Number(s.seasonNumber ?? 1);
                  if (Number.isFinite(sn) && sn >= 1) seasonNumbers.add(sn);
                }
                for (const ep of rawEps) {
                  const sn = Number(ep.season ?? ep.seasonNumber ?? 1) || 1;
                  seasonNumbers.add(sn);
                }

                const seasonIdByNumber = new Map<number, string>();
                for (const sn of [...seasonNumbers].sort((a, b) => a - b)) {
                  const { data: seasonRow } = await supabaseAdmin
                    .from("seasons")
                    .upsert(
                      {
                        series_id: seriesId,
                        season_number: sn,
                        title: `Season ${sn}`,
                        poster_url: coverProxy,
                        release_year: seriesFields.release_year,
                        yocinema_season_id: `${summary._id}:s${sn}`,
                        yocinema_synced_at: nowIso,
                        updated_at: nowIso,
                      },
                      { onConflict: "series_id,season_number" },
                    )
                    .select("id, season_number")
                    .single();
                  if (seasonRow?.id) {
                    seasonIdByNumber.set(sn, seasonRow.id);
                    seasonsSynced++;
                  }
                }

                for (const ep of rawEps) {
                  const seasonNum = Number(ep.season ?? ep.seasonNumber ?? 1) || 1;
                  const epNum = Number(ep.episode ?? ep.episodeNumber ?? 1) || 1;
                  const { data: existingEp } = await supabaseAdmin
                    .from("episodes")
                    .select("id")
                    .eq("series_id", seriesId)
                    .eq("season_number", seasonNum)
                    .eq("episode_number", epNum)
                    .maybeSingle();

                  const epFields = {
                    series_id: seriesId,
                    season_id: seasonIdByNumber.get(seasonNum) ?? null,
                    season_number: seasonNum,
                    episode_number: epNum,
                    title: ep.title?.trim() || `Season ${seasonNum} Episode ${epNum}`,
                    description: ep.description ?? "",
                    duration_minutes: normaliseDurationMinutes(ep.duration),
                    thumbnail_url: toProxyImageUrl(ep.still) || coverProxy,
                    yocinema_episode_id: ep._id ?? null,
                    yocinema_synced_at: nowIso,
                    updated_at: nowIso,
                  };

                  let epId = existingEp?.id;
                  if (epId) {
                    await supabaseAdmin.from("episodes").update(epFields).eq("id", epId);
                  } else {
                    const { data: insertedEp } = await supabaseAdmin
                      .from("episodes")
                      .insert(epFields)
                      .select("id")
                      .single();
                    epId = insertedEp?.id;
                  }

                  if (epId) {
                    const { data: existingSrc } = await supabaseAdmin
                      .from("media_sources")
                      .select("id, bunny_video_id, video_url")
                      .eq("episode_id", epId)
                      .maybeSingle();
                    const hasBunnySource = Boolean(
                      existingSrc?.bunny_video_id ||
                        (existingSrc?.video_url &&
                          /(?:player|iframe)\.mediadelivery\.net\/(?:embed|play)\/|\.b-cdn\.net\//i.test(
                            existingSrc.video_url,
                          )),
                    );
                    const srcPayload = {
                      yocinema_movie_id: summary._id,
                      yocinema_season: seasonNum,
                      yocinema_episode: epNum,
                      video_url:
                        ep.streamUrl ??
                        `${yocinemaBaseUrl()}/movies/${summary._id}/episodes/${seasonNum}/${epNum}/play?type=translated`,
                      updated_at: nowIso,
                    };
                    if (existingSrc) {
                      if (!hasBunnySource) {
                        await supabaseAdmin
                          .from("media_sources")
                          .update(srcPayload)
                          .eq("id", existingSrc.id);
                      }
                    } else {
                      await supabaseAdmin
                        .from("media_sources")
                        .insert({ episode_id: epId, ...srcPayload });
                    }
                    episodesSynced++;
                  }
                }
              }
              seriesSynced++;
            }
          } catch (itemErr) {
            const msg = `${summary.title} (${summary._id}): ${itemErr instanceof Error ? itemErr.message : String(itemErr)}`;
            errors.push(msg);
            await logPersistentError(supabaseAdmin, {
              syncLogId: logId,
              endpoint: `/movies/${summary._id}`,
              error: itemErr,
              context: { yocinemaId: summary._id, title: summary.title, page: currentPage },
            });
          }
        });

        // Flush live progress & invalidate catalog cache after each page with updates
        if (updatedOnPage > 0) {
          invalidateCatalogCache();
          await supabaseAdmin
            .from("yocinema_sync_logs")
            .update({
              movies_synced: moviesSynced,
              series_synced: seriesSynced,
              seasons_synced: seasonsSynced,
              episodes_synced: episodesSynced,
              newly_added: newlyAdded,
              errors: errors.slice(0, 50),
              last_error: errors[0] ?? null,
            })
            .eq("id", logId);
        }
        return updatedOnPage;
      };

      // Process page 1 immediately
      const page1Items = firstPage.movies ?? [];
      pagesCompleted++;
      const page1Updated = await processPageItems(1, page1Items);
      if (syncMode === "incremental" && page1Updated === 0 && page1Items.length > 0) {
        consecutiveSkippedPages++;
      } else {
        consecutiveSkippedPages = 0;
      }

      // Fetch remaining pages concurrently in bounded batches (preserving existing data on any partial failure)
      for (let batchStart = 2; batchStart <= pagesExpected; batchStart += SYNC_LIST_BATCH_SIZE) {
        if (syncMode === "incremental" && consecutiveSkippedPages >= 2) break;

        const batchPageNums: number[] = [];
        for (let p = batchStart; p < batchStart + SYNC_LIST_BATCH_SIZE && p <= pagesExpected; p++) {
          batchPageNums.push(p);
        }

        const batchResults = await Promise.allSettled(
          batchPageNums.map(async (pageNum) => ({
            pageNum,
            list: await listMovies({ page: pageNum, limit: 100, sort: "latest", bypassCache: true }),
          })),
        );

        let shouldStopIncremental = false;
        for (let i = 0; i < batchResults.length; i++) {
          const settled = batchResults[i]!;
          const targetPage = batchPageNums[i]!;
          if (settled.status === "rejected") {
            pagesFailed++;
            const msg = `Page ${targetPage} fetch failed: ${settled.reason instanceof Error ? settled.reason.message : String(settled.reason)}`;
            errors.push(msg);
            await logPersistentError(supabaseAdmin, {
              syncLogId: logId,
              endpoint: `/movies?page=${targetPage}`,
              error: settled.reason,
              context: { page: targetPage, batchStart },
            });
            continue;
          }

          pagesCompleted++;
          const items = settled.value.list.movies ?? [];
          const updatedOnPage = await processPageItems(targetPage, items);
          if (syncMode === "incremental" && updatedOnPage === 0 && items.length > 0) {
            consecutiveSkippedPages++;
            if (consecutiveSkippedPages >= 2) {
              shouldStopIncremental = true;
              break;
            }
          } else {
            consecutiveSkippedPages = 0;
          }
        }

        if (shouldStopIncremental) break;
        if (batchStart + SYNC_LIST_BATCH_SIZE <= pagesExpected) await sleep(100);
      }

      if (moviesSynced + seriesSynced + episodesSynced > 0) {
        invalidateCatalogCache();
      }

      const allRequiredPagesVerified =
        pagesFailed === 0 && (syncMode === "incremental" || pagesCompleted >= pagesExpected);
      const status: SyncResult["status"] =
        errors.length === 0 && allRequiredPagesVerified
          ? "success"
          : moviesSynced + seriesSynced > 0 || pagesCompleted > 0
            ? "partial"
            : "failed";
      const durationMs = Math.max(0, Date.now() - syncStartedAt);
      recordYocinemaSyncDuration(durationMs);
      const finishedAt = new Date().toISOString();

      await supabaseAdmin
        .from("yocinema_sync_logs")
        .update({
          finished_at: finishedAt,
          status,
          movies_synced: moviesSynced,
          series_synced: seriesSynced,
          seasons_synced: seasonsSynced,
          episodes_synced: episodesSynced,
          newly_added: newlyAdded,
          errors: errors.slice(0, 50),
          last_error: errors[0] ?? null,
        })
        .eq("id", logId);

      await updateApiConfigAfterSync(supabaseAdmin, status, finishedAt);

      return {
        logId,
        status,
        moviesSynced,
        seriesSynced,
        seasonsSynced,
        episodesSynced,
        newlyAdded,
        durationMs,
        pagesExpected,
        pagesCompleted,
        pagesFailed,
        errors,
      };
    } catch (fatalErr) {
      const msg = fatalErr instanceof Error ? fatalErr.message : String(fatalErr);
      const durationMs = Math.max(0, Date.now() - syncStartedAt);
      recordYocinemaSyncDuration(durationMs);
      const finishedAt = new Date().toISOString();
      errors.push(msg);
      await logPersistentError(supabaseAdmin, {
        syncLogId: logId,
        endpoint: "/movies",
        error: fatalErr,
        context: { triggerType, fatal: true },
      });
      await supabaseAdmin
        .from("yocinema_sync_logs")
        .update({
          finished_at: finishedAt,
          status: "failed",
          movies_synced: moviesSynced,
          series_synced: seriesSynced,
          seasons_synced: seasonsSynced,
          episodes_synced: episodesSynced,
          newly_added: newlyAdded,
          errors: errors.slice(0, 50),
          last_error: msg,
        })
        .eq("id", logId);
      await updateApiConfigAfterSync(supabaseAdmin, "failed", finishedAt);
      return {
        logId,
        status: "failed",
        moviesSynced,
        seriesSynced,
        seasonsSynced,
        episodesSynced,
        newlyAdded,
        durationMs,
        pagesExpected,
        pagesCompleted,
        pagesFailed,
        errors,
      };
    }
  })().finally(() => {
    activeSync = null;
  });

  activeSync = run;
  return run;
}

/** Starts a catalogue sync in the background so interactive admin requests never hit HTTP timeouts. */
export function startYocinemaSyncInBackground(opts: {
  triggerType?: "manual" | "scheduled";
  maxPages?: number;
  mode?: "incremental" | "full";
  staleAfterHours?: number;
} = {}): { started: boolean; alreadyRunning: boolean } {
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED) {
    return { started: false, alreadyRunning: false };
  }
  if (isYocinemaSyncRunning()) {
    return { started: false, alreadyRunning: true };
  }
  void syncYocinemaCatalog(opts).catch((err) => {
    console.error("[YOCINEMA Background Sync] failed:", err);
  });
  return { started: true, alreadyRunning: false };
}

/**
 * Safely deletes all movies (and optionally all series/episodes) from PostgreSQL and immediately
 * re-syncs the entire catalogue from YOCINEMA.
 * Always verifies database schema and live YOCINEMA API availability BEFORE deleting any rows.
 */
export async function purgeAllMoviesAndResync(opts: {
  triggerType?: "manual" | "scheduled";
  includeSeries?: boolean;
  background?: boolean;
} = {}): Promise<PurgeAndResyncResult> {
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED) {
    return {
      ok: false,
      status: "failed",
      deletedMovies: 0,
      deletedSeries: 0,
      logId: "",
      errors: ["YoCinema movie API is disconnected."],
    };
  }
  if (isYocinemaSyncRunning()) {
    return {
      ok: false,
      status: "failed",
      deletedMovies: 0,
      deletedSeries: 0,
      logId: "",
      errors: ["A YOCINEMA synchronization or purge is already in progress. Wait for it to finish."],
    };
  }

  activePurge = true;
  try {
    const triggerType = opts.triggerType ?? "manual";
    const includeSeries = opts.includeSeries ?? false;
    const background = opts.background ?? true;

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { invalidateCatalogCache, playUrlCache } = await import("./cache.server");

    const sbConfig = resolveServerSupabaseConfig();
    if (sbConfig.url && !sbConfig.serviceRoleKey) {
      return {
        ok: false,
        status: "failed",
        deletedMovies: 0,
        deletedSeries: 0,
        logId: "",
        errors: [
          "SUPABASE_SERVICE_ROLE_KEY is missing in server environment secrets. Reset aborted.",
        ],
      };
    }

    if (!yocinemaConfigured()) {
      return {
        ok: false,
        status: "failed",
        deletedMovies: 0,
        deletedSeries: 0,
        logId: "",
        errors: [
          "YOCINEMA_API_KEY is not configured. Aborted before deleting any movies.",
        ],
      };
    }

    const schema = await verifyYocinemaDatabaseSchema(supabaseAdmin);
    if (!schema.ready) {
      return {
        ok: false,
        status: "failed",
        deletedMovies: 0,
        deletedSeries: 0,
        logId: "",
        errors: [
          schema.credentialError ||
            `Database schema is not ready (${schema.error}). Aborted before deleting any movies.`,
        ],
      };
    }

    // Preflight live upstream API check BEFORE wiping a single row from PostgreSQL
    try {
      const probe = await listMovies({ page: 1, limit: 1, sort: "latest", bypassCache: true });
      const probeTotalPages = Number(probe.pagination?.totalPages ?? 0);
      if (!Array.isArray(probe.movies) || probe.movies.length === 0 || probeTotalPages < 1) {
        return {
          ok: false,
          status: "failed",
          deletedMovies: 0,
          deletedSeries: 0,
          logId: "",
          errors: [
            "YOCINEMA API returned an empty or incomplete catalogue during preflight verification. Aborted without deleting existing movies.",
          ],
        };
      }
    } catch (probeErr) {
      const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
      return {
        ok: false,
        status: "failed",
        deletedMovies: 0,
        deletedSeries: 0,
        logId: "",
        errors: [
          `YOCINEMA API preflight check failed (${msg}). Aborted without deleting existing movies.`,
        ],
      };
    }

    // Delete only YOCINEMA-owned movies (ON DELETE CASCADE cleans related rows)
    const deletedMovies = await deleteYocinemaRowsInBatches(supabaseAdmin, "movies");
    let deletedSeries = 0;
    if (includeSeries) {
      deletedSeries = await deleteYocinemaRowsInBatches(supabaseAdmin, "series");
    }

    invalidateCatalogCache();
    playUrlCache.clear();

    // Release purge lock right before handing off to syncYocinemaCatalog
    activePurge = false;

    if (background) {
      void syncYocinemaCatalog({ triggerType, mode: "full" }).catch((err) => {
        console.error("[YOCINEMA Purge+Resync Background] failed:", err);
      });
      return {
        ok: true,
        status: "started",
        deletedMovies,
        deletedSeries,
        logId: "",
        errors: [],
      };
    }

    const syncResult = await syncYocinemaCatalog({ triggerType, mode: "full" });
    return {
      ok: syncResult.status !== "failed",
      status: syncResult.status,
      deletedMovies,
      deletedSeries,
      logId: syncResult.logId,
      syncResult,
      errors: syncResult.errors,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: "failed",
      deletedMovies: 0,
      deletedSeries: 0,
      logId: "",
      errors: [msg],
    };
  } finally {
    activePurge = false;
  }
}

/** Starts a lightweight 6-hour background sync timer in long-lived Node runtime when YOCINEMA_API_KEY is configured. */
export function ensureYocinemaScheduler() {
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED) return;
  if (schedulerStarted) return;
  const isWorkers =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
  if (isWorkers || typeof process === "undefined" || process.env["VITEST"] || !yocinemaConfigured()) {
    return;
  }
  schedulerStarted = true;
  const SIX_HOURS = 6 * 60 * 60 * 1000;

  void (async () => {
    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { data } = await supabaseAdmin
        .from("yocinema_sync_logs")
        .select("finished_at, started_at")
        .in("status", ["success", "partial"])
        .order("started_at", { ascending: false })
        .limit(1);
      const lastRow = data?.[0];
      const lastTs = lastRow?.finished_at || lastRow?.started_at || null;
      const lastMs = lastTs ? Date.parse(lastTs) : 0;
      if (!lastMs || Date.now() - lastMs >= SIX_HOURS) {
        await syncYocinemaCatalog({ triggerType: "scheduled" });
      }
    } catch (err) {
      console.error(
        "[YOCINEMA Boot Sync] warning:",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();

  const timer = setInterval(() => {
    syncYocinemaCatalog({ triggerType: "scheduled" }).catch((err) => {
      console.error("[YOCINEMA Scheduled Sync] failed:", err);
    });
  }, SIX_HOURS);
  if (typeof timer === "object" && "unref" in timer) timer.unref();
}
