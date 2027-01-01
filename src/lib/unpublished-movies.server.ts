// Server-only Catalog Movie Moderation / Unpublish Store:
// - Allows administrators to unpublish (hide) unwanted movies from live external catalogs
//   (Live Translated MunoWatch/SoftWatch & Non-Translated/Nollywood Axis) in addition to
//   database-stored movies (`movies.published`).
// - Persists in Postgres/Supabase (`public.catalog_unpublished_movies` with automatic table
//   bootstrap when DATABASE_URL is configured, fallback via `munowatch_sync_logs`, and
//   in-memory global fallback when Supabase is not configured).
// - Enforces strict input normalization, bounded list sizes, and server-side admin-only writes.
// SECURITY: Never import this file into client/browser bundles.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { invalidateCatalogCache } from "./cache.server";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import { resolveServerSupabaseConfig } from "./supabase-url.server";

export const UNPUBLISHED_MOVIES_SETUP_SQL = `
CREATE TABLE IF NOT EXISTS public.catalog_unpublished_movies (
  item_key text PRIMARY KEY,
  source text NOT NULL CHECK (source IN ('live', 'axis')),
  munowatch_id text NULL,
  detail_path text NULL,
  slug text NULL,
  title text NOT NULL DEFAULT '',
  poster_url text NOT NULL DEFAULT '',
  vj_name text NOT NULL DEFAULT '',
  release_year integer NULL,
  reason text NOT NULL DEFAULT '',
  unpublished_at timestamptz NOT NULL DEFAULT now(),
  unpublished_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  unpublished_by_email text NULL
);
CREATE INDEX IF NOT EXISTS idx_catalog_unpublished_movies_source
  ON public.catalog_unpublished_movies (source, unpublished_at DESC);
ALTER TABLE public.catalog_unpublished_movies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.catalog_unpublished_movies FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.catalog_unpublished_movies TO service_role;
`;

export type ExternalMovieSource = "live" | "axis";

export type UnpublishedMovieRecord = {
  itemKey: string;
  source: ExternalMovieSource;
  munowatchId: string | null;
  detailPath: string | null;
  slug: string | null;
  title: string;
  posterUrl: string;
  vjName: string;
  releaseYear: number | null;
  reason: string;
  unpublishedAt: string;
  unpublishedBy: string | null;
  unpublishedByEmail: string | null;
};

export type UnpublishExternalMovieInput = {
  source: ExternalMovieSource;
  munowatchId?: string | null | undefined;
  detailPath?: string | null | undefined;
  slug?: string | null | undefined;
  title: string;
  posterUrl?: string | null | undefined;
  vjName?: string | null | undefined;
  releaseYear?: number | null | undefined;
  reason?: string | null | undefined;
};

export type UnpublishedMoviesSnapshot = {
  items: UnpublishedMovieRecord[];
  byKey: Map<string, UnpublishedMovieRecord>;
  liveMunowatchIds: Set<string>;
  liveSlugs: Set<string>;
  axisDetailPaths: Set<string>;
  storageBackend: "catalog_unpublished_movies" | "fallback_log" | "local_store";
  loadedAt: string;
};

const FALLBACK_LOG_TRIGGER = "app_settings_unpublished_movies";
const CACHE_TTL_MS = 60_000;
const CACHE_STALE_TTL_MS = 10 * 60_000;
const DB_TIMEOUT_MS = 1_500;
const WORKERS_DB_TIMEOUT_MS = 700;
const EDGE_CACHE_TTL_SECONDS = 30;
const EDGE_CACHE_URL = "https://moviestream.internal/cache/v1/unpublished-movies";
const MAX_UNPUBLISHED_ITEMS = 5_000;

const globalStore = globalThis as unknown as {
  __msUnpublishedMoviesCache?: { value: UnpublishedMoviesSnapshot; loadedAtMs: number } | null;
  __msUnpublishedMoviesInFlight?: Promise<UnpublishedMoviesSnapshot> | null;
  __msUnpublishedMoviesFallback?: UnpublishedMovieRecord[] | null;
  __msUnpublishedMoviesBootstrapDone?: boolean;
};

function getWorkersEdgeCache(): Cache | null {
  try {
    if (typeof navigator === "undefined" || navigator.userAgent !== "Cloudflare-Workers") {
      return null;
    }
    const edgeCaches = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
    return edgeCaches?.default ?? null;
  } catch {
    return null;
  }
}

async function readUnpublishedFromEdgeCache(): Promise<UnpublishedMoviesSnapshot | null> {
  const edgeCache = getWorkersEdgeCache();
  if (!edgeCache) return null;
  try {
    const hit = await edgeCache.match(new Request(EDGE_CACHE_URL));
    if (!hit) return null;
    const raw = (await hit.json()) as { items?: Record<string, unknown>[] } | null;
    if (!raw || !Array.isArray(raw.items)) return null;
    const normalized = raw.items
      .map((row) => normalizeRecord(row))
      .filter((r): r is UnpublishedMovieRecord => r !== null);
    return buildSnapshot(normalized, "catalog_unpublished_movies");
  } catch {
    return null;
  }
}

async function writeUnpublishedToEdgeCache(snapshot: UnpublishedMoviesSnapshot): Promise<void> {
  const edgeCache = getWorkersEdgeCache();
  if (!edgeCache) return;
  try {
    // Store ONLY non-PII catalog moderation identifiers in edge cache (never admin IDs or emails)
    const publicItems = snapshot.items.map((item) => ({
      itemKey: item.itemKey,
      source: item.source,
      munowatchId: item.munowatchId,
      detailPath: item.detailPath,
      slug: item.slug,
      title: item.title,
      unpublishedAt: item.unpublishedAt,
    }));
    await edgeCache.put(
      new Request(EDGE_CACHE_URL),
      new Response(JSON.stringify({ items: publicItems }), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${EDGE_CACHE_TTL_SECONDS}`,
        },
      }),
    );
  } catch {
    // Non-fatal
  }
}

function purgeUnpublishedEdgeCache(): void {
  const edgeCache = getWorkersEdgeCache();
  if (!edgeCache) return;
  void edgeCache.delete(new Request(EDGE_CACHE_URL)).catch(() => {});
}

function sanitizeShortText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\p{Cc}+/gu, " ").trim().slice(0, maxLen);
}

function sanitizeOptionalId(raw: unknown, maxLen = 160): string | null {
  const clean = sanitizeShortText(raw, maxLen);
  return clean.length > 0 ? clean : null;
}

function sanitizeOptionalPosterUrl(raw: unknown): string {
  const clean = sanitizeShortText(raw, 600);
  if (!clean) return "";
  if (clean.startsWith("/")) return clean;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // ignore invalid URLs
  }
  return "";
}

function sanitizeOptionalYear(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const year = Math.trunc(n);
  if (year < 1888 || year > 2100) return null;
  return year;
}

function extractMwIdFromSlug(slug: string | null | undefined): string | null {
  if (!slug) return null;
  const trimmed = slug.trim();
  if (/^\d+$/.test(trimmed)) return trimmed;
  const m = /-mw-(\d+)$/i.exec(trimmed);
  return m?.[1] ?? null;
}

export function buildUnpublishedMovieKey(input: {
  source: ExternalMovieSource;
  munowatchId?: string | null | undefined;
  detailPath?: string | null | undefined;
  slug?: string | null | undefined;
}): string | null {
  if (input.source === "axis") {
    const dp = sanitizeOptionalId(input.detailPath, 200);
    if (!dp) return null;
    return `axis:${dp.toLowerCase()}`;
  }
  const mwId =
    sanitizeOptionalId(input.munowatchId, 80) ??
    extractMwIdFromSlug(sanitizeOptionalId(input.slug, 200));
  if (mwId) return `live:${mwId}`;
  const slug = sanitizeOptionalId(input.slug, 200);
  if (slug) return `live-slug:${slug.toLowerCase()}`;
  return null;
}

function normalizeRecord(raw: Record<string, unknown> | null | undefined): UnpublishedMovieRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const source: ExternalMovieSource = raw["source"] === "axis" ? "axis" : "live";
  const munowatchId = sanitizeOptionalId(raw["munowatch_id"] ?? raw["munowatchId"], 80);
  const detailPath = sanitizeOptionalId(raw["detail_path"] ?? raw["detailPath"], 200);
  const slug = sanitizeOptionalId(raw["slug"], 200);
  const rawKey = sanitizeOptionalId(raw["item_key"] ?? raw["itemKey"], 240);
  const itemKey =
    rawKey ??
    buildUnpublishedMovieKey({
      source,
      munowatchId,
      detailPath,
      slug,
    });
  if (!itemKey) return null;

  const rawAt = raw["unpublished_at"] ?? raw["unpublishedAt"];
  const unpublishedAt =
    typeof rawAt === "string" && Number.isFinite(Date.parse(rawAt))
      ? new Date(Date.parse(rawAt)).toISOString()
      : new Date().toISOString();

  return {
    itemKey,
    source,
    munowatchId: munowatchId ?? extractMwIdFromSlug(slug),
    detailPath,
    slug,
    title: sanitizeShortText(raw["title"], 240) || slug || detailPath || munowatchId || "Untitled movie",
    posterUrl: sanitizeOptionalPosterUrl(raw["poster_url"] ?? raw["posterUrl"]),
    vjName: sanitizeShortText(raw["vj_name"] ?? raw["vjName"], 120),
    releaseYear: sanitizeOptionalYear(raw["release_year"] ?? raw["releaseYear"]),
    reason: sanitizeShortText(raw["reason"], 300),
    unpublishedAt,
    unpublishedBy: sanitizeOptionalId(raw["unpublished_by"] ?? raw["unpublishedBy"], 80),
    unpublishedByEmail: sanitizeOptionalId(raw["unpublished_by_email"] ?? raw["unpublishedByEmail"], 200),
  };
}

function buildSnapshot(
  records: UnpublishedMovieRecord[],
  storageBackend: UnpublishedMoviesSnapshot["storageBackend"],
): UnpublishedMoviesSnapshot {
  const deduped = new Map<string, UnpublishedMovieRecord>();
  for (const r of records) {
    if (!r.itemKey) continue;
    deduped.set(r.itemKey, r);
  }
  const items = [...deduped.values()]
    .sort((a, b) => b.unpublishedAt.localeCompare(a.unpublishedAt))
    .slice(0, MAX_UNPUBLISHED_ITEMS);

  const byKey = new Map<string, UnpublishedMovieRecord>();
  const liveMunowatchIds = new Set<string>();
  const liveSlugs = new Set<string>();
  const axisDetailPaths = new Set<string>();

  for (const item of items) {
    byKey.set(item.itemKey, item);
    if (item.source === "live") {
      if (item.munowatchId) liveMunowatchIds.add(item.munowatchId);
      if (item.slug) {
        liveSlugs.add(item.slug.toLowerCase());
        const extracted = extractMwIdFromSlug(item.slug);
        if (extracted) liveMunowatchIds.add(extracted);
      }
      if (item.itemKey.startsWith("live:")) {
        liveMunowatchIds.add(item.itemKey.slice("live:".length));
      } else if (item.itemKey.startsWith("live-slug:")) {
        liveSlugs.add(item.itemKey.slice("live-slug:".length).toLowerCase());
      }
    } else if (item.source === "axis") {
      if (item.detailPath) axisDetailPaths.add(item.detailPath.toLowerCase());
      if (item.itemKey.startsWith("axis:")) {
        axisDetailPaths.add(item.itemKey.slice("axis:".length).toLowerCase());
      }
    }
  }

  return {
    items,
    byKey,
    liveMunowatchIds,
    liveSlugs,
    axisDetailPaths,
    storageBackend,
    loadedAt: new Date().toISOString(),
  };
}

function isUsingLocalFallbackStore(): boolean {
  const cfg = resolveServerSupabaseConfig();
  return !cfg.url || !cfg.serviceRoleKey;
}

function isMissingTableError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const msg = (error.message ?? "").toLowerCase();
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("schema cache")
  );
}

async function tryBootstrapTable(): Promise<boolean> {
  if (globalStore.__msUnpublishedMoviesBootstrapDone) return false;
  globalStore.__msUnpublishedMoviesBootstrapDone = true;
  if (!getResolvedDatabaseUrl()) return false;
  try {
    await executeDatabaseSql(UNPUBLISHED_MOVIES_SETUP_SQL);
    return true;
  } catch {
    return false;
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function loadFromDb(admin?: SupabaseClient<Database>): Promise<UnpublishedMoviesSnapshot> {
  if (!admin && isUsingLocalFallbackStore()) {
    return buildSnapshot(globalStore.__msUnpublishedMoviesFallback ?? [], "local_store");
  }

  const db = admin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const primaryRes = await (db as any)
    .from("catalog_unpublished_movies")
    .select(
      "item_key, source, munowatch_id, detail_path, slug, title, poster_url, vj_name, release_year, reason, unpublished_at, unpublished_by, unpublished_by_email",
    )
    .order("unpublished_at", { ascending: false })
    .limit(MAX_UNPUBLISHED_ITEMS);

  if (!primaryRes.error) {
    const rows = Array.isArray(primaryRes.data) ? (primaryRes.data as Record<string, unknown>[]) : [];
    const normalized = rows
      .map((row) => normalizeRecord(row))
      .filter((r): r is UnpublishedMovieRecord => r !== null);
    return buildSnapshot(normalized, "catalog_unpublished_movies");
  }

  if (isMissingTableError(primaryRes.error)) {
    try {
      const fallbackRes = await db
        .from("munowatch_sync_logs")
        .select("stats_snapshot, started_at")
        .eq("trigger_type", FALLBACK_LOG_TRIGGER)
        .order("started_at", { ascending: false })
        .limit(1);

      if (!fallbackRes.error && fallbackRes.data && fallbackRes.data.length > 0) {
        const snapshot = fallbackRes.data[0]?.stats_snapshot as Record<string, unknown> | null;
        const rawItems = Array.isArray(snapshot?.["items"])
          ? (snapshot?.["items"] as Record<string, unknown>[])
          : [];
        const normalized = rawItems
          .map((row) => normalizeRecord(row))
          .filter((r): r is UnpublishedMovieRecord => r !== null);
        return buildSnapshot(normalized, "fallback_log");
      }
      if (fallbackRes.error) {
        throw fallbackRes.error;
      }
      return buildSnapshot(globalStore.__msUnpublishedMoviesFallback ?? [], "fallback_log");
    } catch (err) {
      throw err instanceof Error ? err : new Error("Failed loading unpublished movies fallback");
    }
  }

  throw primaryRes.error ?? new Error("Failed loading unpublished movies from database");
}

export function invalidateUnpublishedMoviesCache(): void {
  globalStore.__msUnpublishedMoviesCache = null;
  purgeUnpublishedEdgeCache();
  invalidateCatalogCache();
}

export function resetUnpublishedMoviesForTests(): void {
  globalStore.__msUnpublishedMoviesCache = null;
  globalStore.__msUnpublishedMoviesFallback = null;
  globalStore.__msUnpublishedMoviesBootstrapDone = false;
}

export async function getUnpublishedMoviesSnapshot(options?: {
  forceRefresh?: boolean;
  admin?: SupabaseClient<Database>;
}): Promise<UnpublishedMoviesSnapshot> {
  const bypassCache =
    Boolean(options?.forceRefresh) ||
    Boolean(options?.admin) ||
    (typeof process !== "undefined" && Boolean(process.env["VITEST"]));

  const cached = globalStore.__msUnpublishedMoviesCache;
  if (!bypassCache && cached) {
    const ageMs = Date.now() - cached.loadedAtMs;
    if (ageMs < CACHE_TTL_MS) {
      return cached.value;
    }
    if (ageMs < CACHE_STALE_TTL_MS) {
      // Stale-while-revalidate: serve immediately in 0ms and refresh in the background on Node.js
      const isWorkers =
        typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
      if (!isWorkers && !globalStore.__msUnpublishedMoviesInFlight) {
        const bg = withTimeout(loadFromDb(), DB_TIMEOUT_MS)
          .then((raced) => {
            if (!raced.timedOut) {
              globalStore.__msUnpublishedMoviesCache = {
                value: raced.value,
                loadedAtMs: Date.now(),
              };
              return raced.value;
            }
            return cached.value;
          })
          .catch(() => cached.value)
          .finally(() => {
            globalStore.__msUnpublishedMoviesInFlight = null;
          });
        globalStore.__msUnpublishedMoviesInFlight = bg;
      }
      return cached.value;
    }
  }

  const isWorkersRuntime =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";

  if (isWorkersRuntime && !bypassCache) {
    const edgeHit = await readUnpublishedFromEdgeCache();
    if (edgeHit) {
      globalStore.__msUnpublishedMoviesCache = { value: edgeHit, loadedAtMs: Date.now() };
      return edgeHit;
    }
  }

  const timeoutMs = isWorkersRuntime ? WORKERS_DB_TIMEOUT_MS : DB_TIMEOUT_MS;

  try {
    const raced = await withTimeout(loadFromDb(options?.admin), timeoutMs);
    if (!raced.timedOut) {
      if (!options?.admin && raced.value.storageBackend !== "fallback_log") {
        globalStore.__msUnpublishedMoviesCache = {
          value: raced.value,
          loadedAtMs: Date.now(),
        };
        if (isWorkersRuntime) {
          await writeUnpublishedToEdgeCache(raced.value);
        }
      }
      return raced.value;
    }
  } catch (err) {
    if (globalStore.__msUnpublishedMoviesCache?.value) {
      return globalStore.__msUnpublishedMoviesCache.value;
    }
    throw err instanceof Error ? err : new Error("Unpublished movies lookup failed");
  }

  if (globalStore.__msUnpublishedMoviesCache?.value) {
    return globalStore.__msUnpublishedMoviesCache.value;
  }
  throw new Error("Unpublished movies lookup timed out");
}

export function isLiveMovieUnpublished(
  movie:
    | {
        munowatch_id?: string | null;
        munowatchId?: string | null;
        slug?: string | null;
      }
    | null
    | undefined,
  snapshot: UnpublishedMoviesSnapshot,
): boolean {
  if (!movie) return false;
  if (snapshot.liveMunowatchIds.size === 0 && snapshot.liveSlugs.size === 0) return false;
  const mwId = (movie.munowatch_id ?? movie.munowatchId ?? "").trim();
  if (mwId && snapshot.liveMunowatchIds.has(mwId)) return true;
  const slug = (movie.slug ?? "").trim().toLowerCase();
  if (slug) {
    if (snapshot.liveSlugs.has(slug)) return true;
    const fromSlug = extractMwIdFromSlug(slug);
    if (fromSlug && snapshot.liveMunowatchIds.has(fromSlug)) return true;
  }
  return false;
}

export function isAxisTitleUnpublished(
  detailPath: string | null | undefined,
  snapshot: UnpublishedMoviesSnapshot,
): boolean {
  if (!detailPath || snapshot.axisDetailPaths.size === 0) return false;
  return snapshot.axisDetailPaths.has(detailPath.trim().toLowerCase());
}

export function filterPublishedLiveMovies<
  T extends { munowatch_id?: string | null; munowatchId?: string | null; slug?: string | null },
>(movies: T[], snapshot: UnpublishedMoviesSnapshot): T[] {
  if (snapshot.liveMunowatchIds.size === 0 && snapshot.liveSlugs.size === 0) return movies;
  return movies.filter((m) => !isLiveMovieUnpublished(m, snapshot));
}

export function filterPublishedAxisSubjects<T extends { detailPath?: string | null }>(
  subjects: T[],
  snapshot: UnpublishedMoviesSnapshot,
): T[] {
  if (snapshot.axisDetailPaths.size === 0) return subjects;
  return subjects.filter((s) => !isAxisTitleUnpublished(s.detailPath, snapshot));
}

async function persistFallbackSnapshot(
  db: SupabaseClient<Database>,
  items: UnpublishedMovieRecord[],
  nowIso: string,
): Promise<void> {
  const payload = {
    version: 1,
    updated_at: nowIso,
    items: items.slice(0, MAX_UNPUBLISHED_ITEMS).map((item) => ({
      item_key: item.itemKey,
      source: item.source,
      munowatch_id: item.munowatchId,
      detail_path: item.detailPath,
      slug: item.slug,
      title: item.title,
      poster_url: item.posterUrl,
      vj_name: item.vjName,
      release_year: item.releaseYear,
      reason: item.reason,
      unpublished_at: item.unpublishedAt,
      unpublished_by: item.unpublishedBy,
      unpublished_by_email: item.unpublishedByEmail,
    })),
  };

  const fallbackRow: Database["public"]["Tables"]["munowatch_sync_logs"]["Insert"] = {
    trigger_type: FALLBACK_LOG_TRIGGER,
    status: "completed",
    started_at: nowIso,
    finished_at: nowIso,
    stats_snapshot:
      payload as unknown as NonNullable<
        Database["public"]["Tables"]["munowatch_sync_logs"]["Insert"]["stats_snapshot"]
      >,
  };

  await db
    .from("munowatch_sync_logs")
    .insert(fallbackRow)
    .select("id")
    .maybeSingle();
}

export async function unpublishExternalMovies(
  inputs: UnpublishExternalMovieInput[],
  actor: { userId: string; email?: string | null },
  admin?: SupabaseClient<Database>,
): Promise<{ saved: UnpublishedMovieRecord[]; snapshot: UnpublishedMoviesSnapshot }> {
  const nowIso = new Date().toISOString();
  const actorEmail = sanitizeOptionalId(actor.email, 200);
  const prepared: UnpublishedMovieRecord[] = [];
  const seenKeys = new Set<string>();

  for (const input of inputs) {
    const itemKey = buildUnpublishedMovieKey(input);
    if (!itemKey || seenKeys.has(itemKey)) continue;
    seenKeys.add(itemKey);
    const slug = sanitizeOptionalId(input.slug, 200);
    const munowatchId =
      input.source === "live"
        ? sanitizeOptionalId(input.munowatchId, 80) ?? extractMwIdFromSlug(slug)
        : null;
    const detailPath = input.source === "axis" ? sanitizeOptionalId(input.detailPath, 200) : null;
    prepared.push({
      itemKey,
      source: input.source,
      munowatchId,
      detailPath,
      slug,
      title:
        sanitizeShortText(input.title, 240) ||
        slug ||
        detailPath ||
        munowatchId ||
        "Untitled movie",
      posterUrl: sanitizeOptionalPosterUrl(input.posterUrl),
      vjName: sanitizeShortText(input.vjName, 120),
      releaseYear: sanitizeOptionalYear(input.releaseYear),
      reason: sanitizeShortText(input.reason, 300),
      unpublishedAt: nowIso,
      unpublishedBy: actor.userId,
      unpublishedByEmail: actorEmail,
    });
  }

  if (prepared.length === 0) {
    const snapshot = await getUnpublishedMoviesSnapshot(
      admin ? { forceRefresh: true, admin } : { forceRefresh: true },
    );
    return { saved: [], snapshot };
  }

  if (!admin && isUsingLocalFallbackStore()) {
    const existing = globalStore.__msUnpublishedMoviesFallback ?? [];
    const mergedMap = new Map(existing.map((r) => [r.itemKey, r]));
    for (const r of prepared) mergedMap.set(r.itemKey, r);
    const nextList = [...mergedMap.values()];
    globalStore.__msUnpublishedMoviesFallback = nextList;
    const snapshot = buildSnapshot(nextList, "local_store");
    globalStore.__msUnpublishedMoviesCache = { value: snapshot, loadedAtMs: Date.now() };
    invalidateCatalogCache();
    return { saved: prepared, snapshot };
  }

  const db = admin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;
  const rowsToUpsert = prepared.map((r) => ({
    item_key: r.itemKey,
    source: r.source,
    munowatch_id: r.munowatchId,
    detail_path: r.detailPath,
    slug: r.slug,
    title: r.title,
    poster_url: r.posterUrl,
    vj_name: r.vjName,
    release_year: r.releaseYear,
    reason: r.reason,
    unpublished_at: r.unpublishedAt,
    unpublished_by: r.unpublishedBy,
    unpublished_by_email: r.unpublishedByEmail,
  }));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let saveRes = await (db as any)
    .from("catalog_unpublished_movies")
    .upsert(rowsToUpsert, { onConflict: "item_key" })
    .select("item_key");

  if (saveRes.error && isMissingTableError(saveRes.error)) {
    const bootstrapped = await tryBootstrapTable();
    if (bootstrapped) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      saveRes = await (db as any)
        .from("catalog_unpublished_movies")
        .upsert(rowsToUpsert, { onConflict: "item_key" })
        .select("item_key");
    }
  }

  let snapshot: UnpublishedMoviesSnapshot;
  if (!saveRes.error) {
    snapshot = await loadFromDb(db);
  } else if (isMissingTableError(saveRes.error)) {
    const current = await loadFromDb(db);
    const mergedMap = new Map(current.items.map((r) => [r.itemKey, r]));
    for (const r of prepared) mergedMap.set(r.itemKey, r);
    const nextList = [...mergedMap.values()];
    await persistFallbackSnapshot(db, nextList, nowIso);
    snapshot = buildSnapshot(nextList, "fallback_log");
  } else {
    throw new Error(saveRes.error.message || "Failed to unpublish movie.");
  }

  globalStore.__msUnpublishedMoviesFallback = snapshot.items;
  globalStore.__msUnpublishedMoviesCache = { value: snapshot, loadedAtMs: Date.now() };
  purgeUnpublishedEdgeCache();
  invalidateCatalogCache();
  return { saved: prepared, snapshot };
}

export async function republishExternalMovies(
  itemKeys: string[],
  admin?: SupabaseClient<Database>,
): Promise<{ removedKeys: string[]; snapshot: UnpublishedMoviesSnapshot }> {
  const cleanKeys = [...new Set(itemKeys.map((k) => sanitizeShortText(k, 240)).filter(Boolean))];
  if (cleanKeys.length === 0) {
    const snapshot = await getUnpublishedMoviesSnapshot(
      admin ? { forceRefresh: true, admin } : { forceRefresh: true },
    );
    return { removedKeys: [], snapshot };
  }

  if (!admin && isUsingLocalFallbackStore()) {
    const keySet = new Set(cleanKeys);
    const nextList = (globalStore.__msUnpublishedMoviesFallback ?? []).filter(
      (r) => !keySet.has(r.itemKey),
    );
    globalStore.__msUnpublishedMoviesFallback = nextList;
    const snapshot = buildSnapshot(nextList, "local_store");
    globalStore.__msUnpublishedMoviesCache = { value: snapshot, loadedAtMs: Date.now() };
    invalidateCatalogCache();
    return { removedKeys: cleanKeys, snapshot };
  }

  const db = admin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const delRes = await (db as any)
    .from("catalog_unpublished_movies")
    .delete()
    .in("item_key", cleanKeys);

  let snapshot: UnpublishedMoviesSnapshot;
  if (!delRes.error) {
    snapshot = await loadFromDb(db);
  } else if (isMissingTableError(delRes.error)) {
    const nowIso = new Date().toISOString();
    const current = await loadFromDb(db);
    const keySet = new Set(cleanKeys);
    const nextList = current.items.filter((r) => !keySet.has(r.itemKey));
    await persistFallbackSnapshot(db, nextList, nowIso);
    snapshot = buildSnapshot(nextList, "fallback_log");
  } else {
    throw new Error(delRes.error.message || "Failed to republish movie.");
  }

  globalStore.__msUnpublishedMoviesFallback = snapshot.items;
  globalStore.__msUnpublishedMoviesCache = { value: snapshot, loadedAtMs: Date.now() };
  purgeUnpublishedEdgeCache();
  invalidateCatalogCache();
  return { removedKeys: cleanKeys, snapshot };
}
