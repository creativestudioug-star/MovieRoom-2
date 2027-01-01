// Server-only persistent Database Cache & Poster Mirroring service for the Axis Non-Translated catalog.
// - Stores ONLY public catalog listings, title details, seasons, and poster mirror references.
// - NEVER persists expiring/per-viewer Axis playback stream URLs or API keys in the database.
// - Auto-bootstraps PostgreSQL tables when DATABASE_URL is available, falls back cleanly when DB is absent.
// - Mirrors Axis posters once into Cloudflare R2 (preferred) or Supabase Storage (`axis-posters` public bucket)
//   so browsers and edge CDNs serve permanent, fast-loading poster assets instead of rotating tokenized URLs.

import crypto from "node:crypto";
import { createR2PresignedUrl, getR2Config } from "./android-app.server";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import { resolveServerSupabaseConfig } from "./supabase-url.server";

export type AxisPosterKind = "cover" | "banner" | "avatar" | "category";

export type AxisPosterAssetRecord = {
  posterKey: string;
  subjectId: string | null;
  detailPath: string | null;
  kind: AxisPosterKind;
  mirroredUrl: string | null;
  sourceUrl: string | null;
  contentType: string | null;
  updatedAtMs: number;
};

export const AXIS_DB_CACHE_SETUP_SQL = `
CREATE TABLE IF NOT EXISTS public.axis_catalog_cache (
  cache_key text PRIMARY KEY,
  payload jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS axis_catalog_cache_expires_idx ON public.axis_catalog_cache (expires_at);
ALTER TABLE public.axis_catalog_cache ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.axis_catalog_cache FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.axis_catalog_cache TO service_role;

CREATE TABLE IF NOT EXISTS public.axis_poster_assets (
  poster_key text PRIMARY KEY,
  subject_id text NULL,
  detail_path text NULL,
  kind text NOT NULL DEFAULT 'cover',
  mirrored_url text NULL,
  source_url text NULL,
  content_type text NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS axis_poster_assets_detail_idx ON public.axis_poster_assets (detail_path);
ALTER TABLE public.axis_poster_assets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.axis_poster_assets FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.axis_poster_assets TO service_role;
`;

const POSTER_KEY_RE = /^[a-zA-Z0-9._-]{3,120}$/;
const MAX_POSTER_MEMORY_ENTRIES = 4_000;
const DB_OP_TIMEOUT_MS = 550;
const DB_POSTER_HYDRATE_TIMEOUT_MS = 400;
const DB_STALE_WINDOW_MS = 24 * 60 * 60_000; // Serve stale DB snapshot up to 24h while refreshing in background
const SUPABASE_POSTER_BUCKET = "axis-posters";
const MAX_MIRROR_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB safety cap

const globalAxisDb = globalThis as unknown as {
  __msAxisPosterMemory?: Map<string, AxisPosterAssetRecord>;
  __msAxisMirrorInFlight?: Set<string>;
  __msAxisDbBootstrapPromise?: Promise<boolean> | null;
  __msAxisDbUnavailableUntilMs?: number;
  __msAxisStorageBucketReady?: boolean;
};

function getPosterMemory(): Map<string, AxisPosterAssetRecord> {
  if (!globalAxisDb.__msAxisPosterMemory) {
    globalAxisDb.__msAxisPosterMemory = new Map();
  }
  const map = globalAxisDb.__msAxisPosterMemory;
  if (map.size > MAX_POSTER_MEMORY_ENTRIES) {
    let drop = Math.floor(MAX_POSTER_MEMORY_ENTRIES * 0.2);
    for (const k of map.keys()) {
      map.delete(k);
      if (--drop <= 0) break;
    }
  }
  return map;
}

function getMirrorInFlight(): Set<string> {
  if (!globalAxisDb.__msAxisMirrorInFlight) {
    globalAxisDb.__msAxisMirrorInFlight = new Set();
  }
  return globalAxisDb.__msAxisMirrorInFlight;
}

function isDbEnabled(): boolean {
  if (typeof process !== "undefined" && process.env["VITEST"]) return false;
  if ((globalAxisDb.__msAxisDbUnavailableUntilMs ?? 0) > Date.now()) return false;
  const supa = resolveServerSupabaseConfig();
  return Boolean(supa?.url && supa?.serviceRoleKey);
}

async function ensureAxisDbTables(): Promise<boolean> {
  if (!isDbEnabled()) return false;
  if (globalAxisDb.__msAxisDbBootstrapPromise) {
    return globalAxisDb.__msAxisDbBootstrapPromise;
  }
  globalAxisDb.__msAxisDbBootstrapPromise = (async () => {
    try {
      if (getResolvedDatabaseUrl()) {
        await executeDatabaseSql(AXIS_DB_CACHE_SETUP_SQL);
      }
      return true;
    } catch {
      return true;
    }
  })();
  return globalAxisDb.__msAxisDbBootstrapPromise;
}

function markDbTransientlyUnavailable(err: unknown): void {
  const msg =
    err && typeof err === "object" && "message" in err ? String((err as { message?: unknown }).message) : "";
  const code =
    err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
  if (
    code === "42P01" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("schema cache")
  ) {
    // Pause DB reads for 5 minutes if tables don't exist yet and DATABASE_URL isn't set
    globalAxisDb.__msAxisDbUnavailableUntilMs = Date.now() + 5 * 60_000;
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ============================================================================
// Persistent DB Catalog Cache (metadata, details, seasons — NEVER stream URLs)
// ============================================================================

export type AxisDbCacheReadResult<T> = {
  hit: boolean;
  fresh: boolean;
  value?: T;
};

export async function readAxisCatalogDbCache<T>(cacheKey: string): Promise<AxisDbCacheReadResult<T>> {
  if (!isDbEnabled()) return { hit: false, fresh: false };
  // Trigger table bootstrap lazily in the background — never block catalog reads on DDL
  void ensureAxisDbTables();

  return withTimeout(
    (async (): Promise<AxisDbCacheReadResult<T>> => {
      try {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data, error } = await (supabaseAdmin as unknown as {
          from: (table: string) => {
            select: (cols: string) => {
              eq: (col: string, val: string) => {
                maybeSingle: () => Promise<{
                  data: { payload?: unknown; expires_at?: string; updated_at?: string } | null;
                  error: unknown;
                }>;
              };
            };
          };
        })
          .from("axis_catalog_cache")
          .select("payload, expires_at, updated_at")
          .eq("cache_key", cacheKey)
          .maybeSingle();

        if (error) {
          markDbTransientlyUnavailable(error);
          return { hit: false, fresh: false };
        }
        if (!data || data.payload == null) return { hit: false, fresh: false };

        const now = Date.now();
        const expiresMs = data.expires_at ? Date.parse(data.expires_at) : 0;
        const updatedMs = data.updated_at ? Date.parse(data.updated_at) : 0;
        const fresh = Number.isFinite(expiresMs) && expiresMs > now;
        const withinStale =
          fresh || (Number.isFinite(updatedMs) && now - updatedMs <= DB_STALE_WINDOW_MS);

        if (!withinStale) return { hit: false, fresh: false };
        return { hit: true, fresh, value: data.payload as T };
      } catch (err) {
        markDbTransientlyUnavailable(err);
        return { hit: false, fresh: false };
      }
    })(),
    DB_OP_TIMEOUT_MS,
    { hit: false, fresh: false },
  );
}

export function writeAxisCatalogDbCacheAsync(
  cacheKey: string,
  payload: unknown,
  ttlMs: number,
): void {
  if (!isDbEnabled()) return;
  void (async () => {
    try {
      await ensureAxisDbTables();
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const nowIso = new Date().toISOString();
      const expiresIso = new Date(Date.now() + Math.max(30_000, ttlMs)).toISOString();
      const { error } = await (supabaseAdmin as unknown as {
        from: (table: string) => {
          upsert: (
            row: Record<string, unknown>,
            opts: { onConflict: string },
          ) => Promise<{ error: unknown }>;
        };
      })
        .from("axis_catalog_cache")
        .upsert(
          {
            cache_key: cacheKey,
            payload,
            updated_at: nowIso,
            expires_at: expiresIso,
          },
          { onConflict: "cache_key" },
        );
      if (error) markDbTransientlyUnavailable(error);
    } catch (err) {
      markDbTransientlyUnavailable(err);
    }
  })();
}

// ============================================================================
// Stable Poster Keys, DB Lookup & Automatic R2 / Supabase Storage Mirroring
// ============================================================================

export function buildAxisPosterKey(params: {
  subjectId?: string | null | undefined;
  detailPath?: string | null | undefined;
  kind: AxisPosterKind;
  stableSeed?: string | null | undefined;
}): string {
  const cleanSubject = (params.subjectId ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
  if (cleanSubject && cleanSubject.length <= 64) {
    return `s-${cleanSubject}-${params.kind}`;
  }
  const cleanDetail = (params.detailPath ?? "").trim().replace(/[^a-zA-Z0-9._-]/g, "");
  if (cleanDetail && cleanDetail.length <= 80) {
    return `d-${cleanDetail}-${params.kind}`;
  }
  const seed = (params.stableSeed ?? `${params.kind}:unknown`).trim();
  const hash = crypto.createHash("sha256").update(seed).digest("hex").slice(0, 20);
  return `h-${hash}-${params.kind}`;
}

export function isValidAxisPosterKey(raw: string | null | undefined): raw is string {
  return typeof raw === "string" && POSTER_KEY_RE.test(raw.trim());
}

export function buildStableAxisPosterProxyPath(
  posterKey: string,
  detailPath?: string | null,
): string {
  const qs = new URLSearchParams({ k: posterKey });
  const cleanDp = (detailPath ?? "").trim();
  if (cleanDp && /^[a-zA-Z0-9._-]{1,180}$/.test(cleanDp)) {
    qs.set("dp", cleanDp);
  }
  return `/api/yocinema-axis/poster?${qs.toString()}`;
}

const pendingPosterUpserts = new Map<string, AxisPosterAssetRecord>();
let posterFlushTimer: ReturnType<typeof setTimeout> | null = null;

function flushPendingPosterUpserts(): void {
  posterFlushTimer = null;
  if (!isDbEnabled() || pendingPosterUpserts.size === 0) {
    pendingPosterUpserts.clear();
    return;
  }
  const batch = Array.from(pendingPosterUpserts.values());
  pendingPosterUpserts.clear();

  void (async () => {
    try {
      await ensureAxisDbTables();
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const rows = batch.map((rec) => ({
        poster_key: rec.posterKey,
        subject_id: rec.subjectId,
        detail_path: rec.detailPath,
        kind: rec.kind,
        ...(rec.mirroredUrl ? { mirrored_url: rec.mirroredUrl } : {}),
        ...(rec.sourceUrl ? { source_url: rec.sourceUrl } : {}),
        ...(rec.contentType ? { content_type: rec.contentType } : {}),
        updated_at: new Date(rec.updatedAtMs).toISOString(),
      }));
      const { error } = await (supabaseAdmin as unknown as {
        from: (table: string) => {
          upsert: (
            rows: Array<Record<string, unknown>>,
            opts: { onConflict: string },
          ) => Promise<{ error: unknown }>;
        };
      })
        .from("axis_poster_assets")
        .upsert(rows, { onConflict: "poster_key" });
      if (error) markDbTransientlyUnavailable(error);
    } catch (err) {
      markDbTransientlyUnavailable(err);
    }
  })();
}

function schedulePosterDbUpsert(record: AxisPosterAssetRecord): void {
  if (!isDbEnabled()) return;
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") return;
  pendingPosterUpserts.set(record.posterKey, record);
  if (pendingPosterUpserts.size >= 40) {
    if (posterFlushTimer) {
      clearTimeout(posterFlushTimer);
      posterFlushTimer = null;
    }
    flushPendingPosterUpserts();
    return;
  }
  if (!posterFlushTimer) {
    posterFlushTimer = setTimeout(flushPendingPosterUpserts, 250);
    if (typeof posterFlushTimer === "object" && "unref" in posterFlushTimer && typeof posterFlushTimer.unref === "function") {
      posterFlushTimer.unref();
    }
  }
}

/**
 * Registers a rotating upstream Axis image URL under its stable poster key and returns:
 * - The permanent R2 / Supabase Storage CDN URL if already mirrored, OR
 * - A stable, edge-cacheable `/api/yocinema-axis/poster?k=...` URL (zero rotating tokens).
 */
export function registerAndRewriteAxisPosterUrl(params: {
  subjectId?: string | null | undefined;
  detailPath?: string | null | undefined;
  kind: AxisPosterKind;
  rawUrl: string;
  stableSeed?: string | null | undefined;
}): string {
  const raw = params.rawUrl.trim();
  if (!raw) return "";
  if (raw.startsWith("/api/yocinema-axis/poster")) return raw;

  const posterKey = buildAxisPosterKey({
    subjectId: params.subjectId,
    detailPath: params.detailPath,
    kind: params.kind,
    stableSeed: params.stableSeed ?? raw,
  });

  const mem = getPosterMemory();
  const existing = mem.get(posterKey);
  const now = Date.now();
  const updated: AxisPosterAssetRecord = {
    posterKey,
    subjectId: params.subjectId?.trim() || existing?.subjectId || null,
    detailPath: params.detailPath?.trim() || existing?.detailPath || null,
    kind: params.kind,
    mirroredUrl: existing?.mirroredUrl || null,
    sourceUrl: raw,
    contentType: existing?.contentType || null,
    updatedAtMs: now,
  };
  mem.set(posterKey, updated);
  schedulePosterDbUpsert(updated);

  if (updated.mirroredUrl) {
    return updated.mirroredUrl;
  }
  return buildStableAxisPosterProxyPath(posterKey, updated.detailPath);
}

/**
 * Batch-hydrates permanent mirrored poster URLs from `public.axis_poster_assets` into L1 memory
 * so catalog feeds immediately emit direct R2 / Storage CDN URLs when already mirrored.
 */
export async function hydrateMirroredPosterUrls(posterKeys: string[]): Promise<Map<string, string>> {
  const unique = Array.from(new Set(posterKeys.filter(isValidAxisPosterKey)));
  const resolved = new Map<string, string>();
  const mem = getPosterMemory();
  const missing: string[] = [];

  for (const key of unique) {
    const rec = mem.get(key);
    if (rec?.mirroredUrl) {
      resolved.set(key, rec.mirroredUrl);
    } else {
      missing.push(key);
    }
  }

  if (missing.length === 0 || !isDbEnabled()) return resolved;
  void ensureAxisDbTables();

  await withTimeout(
    (async () => {
      try {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data, error } = await (supabaseAdmin as unknown as {
          from: (table: string) => {
            select: (cols: string) => {
              in: (col: string, vals: string[]) => Promise<{
                data: Array<{
                  poster_key?: string;
                  mirrored_url?: string | null;
                  source_url?: string | null;
                  content_type?: string | null;
                  subject_id?: string | null;
                  detail_path?: string | null;
                  kind?: string | null;
                }> | null;
                error: unknown;
              }>;
            };
          };
        })
          .from("axis_poster_assets")
          .select("poster_key, mirrored_url, source_url, content_type, subject_id, detail_path, kind")
          .in("poster_key", missing.slice(0, 120));

        if (error) {
          markDbTransientlyUnavailable(error);
          return;
        }
        for (const row of data ?? []) {
          if (!row.poster_key) continue;
          const prev = mem.get(row.poster_key);
          const merged: AxisPosterAssetRecord = {
            posterKey: row.poster_key,
            subjectId: prev?.subjectId ?? row.subject_id ?? null,
            detailPath: prev?.detailPath ?? row.detail_path ?? null,
            kind: (prev?.kind ?? row.kind ?? "cover") as AxisPosterKind,
            mirroredUrl: row.mirrored_url || prev?.mirroredUrl || null,
            sourceUrl: prev?.sourceUrl ?? row.source_url ?? null,
            contentType: row.content_type || prev?.contentType || null,
            updatedAtMs: Date.now(),
          };
          mem.set(row.poster_key, merged);
          if (merged.mirroredUrl) {
            resolved.set(row.poster_key, merged.mirroredUrl);
          }
        }
      } catch (err) {
        markDbTransientlyUnavailable(err);
      }
    })(),
    DB_POSTER_HYDRATE_TIMEOUT_MS,
    undefined,
  );

  return resolved;
}

export function getMemoryMirroredPosterUrl(posterKey: string): string | null {
  if (!isValidAxisPosterKey(posterKey)) return null;
  return getPosterMemory().get(posterKey)?.mirroredUrl ?? null;
}

export async function lookupAxisPosterAsset(
  posterKey: string,
): Promise<AxisPosterAssetRecord | null> {
  if (!isValidAxisPosterKey(posterKey)) return null;
  const mem = getPosterMemory();
  const cached = mem.get(posterKey);
  if (cached?.mirroredUrl || cached?.sourceUrl) {
    return cached;
  }

  if (!isDbEnabled()) return cached ?? null;
  void ensureAxisDbTables();

  return withTimeout(
    (async () => {
      try {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data, error } = await (supabaseAdmin as unknown as {
          from: (table: string) => {
            select: (cols: string) => {
              eq: (col: string, val: string) => {
                maybeSingle: () => Promise<{
                  data: {
                    poster_key?: string;
                    subject_id?: string | null;
                    detail_path?: string | null;
                    kind?: string | null;
                    mirrored_url?: string | null;
                    source_url?: string | null;
                    content_type?: string | null;
                  } | null;
                  error: unknown;
                }>;
              };
            };
          };
        })
          .from("axis_poster_assets")
          .select("poster_key, subject_id, detail_path, kind, mirrored_url, source_url, content_type")
          .eq("poster_key", posterKey)
          .maybeSingle();

        if (error) {
          markDbTransientlyUnavailable(error);
          return cached ?? null;
        }
        if (!data?.poster_key) return cached ?? null;

        const record: AxisPosterAssetRecord = {
          posterKey: data.poster_key,
          subjectId: data.subject_id ?? null,
          detailPath: data.detail_path ?? null,
          kind: (data.kind ?? "cover") as AxisPosterKind,
          mirroredUrl: data.mirrored_url ?? null,
          sourceUrl: data.source_url ?? null,
          contentType: data.content_type ?? null,
          updatedAtMs: Date.now(),
        };
        mem.set(posterKey, record);
        return record;
      } catch (err) {
        markDbTransientlyUnavailable(err);
        return cached ?? null;
      }
    })(),
    DB_OP_TIMEOUT_MS,
    cached ?? null,
  );
}

function extensionForImageContentType(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower.includes("webp")) return "webp";
  if (lower.includes("avif")) return "avif";
  if (lower.includes("png")) return "png";
  if (lower.includes("gif")) return "gif";
  return "jpg";
}

async function uploadPosterToR2(
  objectKey: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<string | null> {
  const cfg = getR2Config();
  if (!cfg || !cfg.publicUrl) return null;
  try {
    const putUrl = createR2PresignedUrl({
      config: cfg,
      method: "PUT",
      objectKey,
      expiresSeconds: 180,
    });
    const res = await fetch(putUrl, {
      method: "PUT",
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
      },
      body: bytes as unknown as BodyInit,
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    return `${cfg.publicUrl}/${objectKey}`;
  } catch {
    return null;
  }
}

async function uploadPosterToSupabaseStorage(
  objectKey: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<string | null> {
  const supa = resolveServerSupabaseConfig();
  if (!supa?.url || !supa?.serviceRoleKey) return null;
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    if (!globalAxisDb.__msAxisStorageBucketReady) {
      await supabaseAdmin.storage
        .createBucket(SUPABASE_POSTER_BUCKET, {
          public: true,
          fileSizeLimit: MAX_MIRROR_IMAGE_BYTES,
          allowedMimeTypes: ["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"],
        })
        .catch(() => null);
      globalAxisDb.__msAxisStorageBucketReady = true;
    }

    const { error } = await supabaseAdmin.storage
      .from(SUPABASE_POSTER_BUCKET)
      .upload(objectKey, bytes, {
        contentType,
        cacheControl: "31536000",
        upsert: true,
      });
    if (error) return null;

    const { data: pub } = supabaseAdmin.storage.from(SUPABASE_POSTER_BUCKET).getPublicUrl(objectKey);
    return pub?.publicUrl || null;
  } catch {
    return null;
  }
}

/**
 * Mirrors an Axis poster image once to Cloudflare R2 (preferred) or Supabase Storage in the background
 * and stores its permanent public CDN URL in memory + `public.axis_poster_assets`.
 */
export function mirrorAxisPosterInBackground(params: {
  posterKey: string;
  bytes: Uint8Array;
  contentType: string;
  subjectId?: string | null;
  detailPath?: string | null;
  kind?: AxisPosterKind;
  sourceUrl?: string | null;
}): void {
  if (typeof process !== "undefined" && process.env["VITEST"]) return;
  if (!isValidAxisPosterKey(params.posterKey)) return;
  if (params.bytes.byteLength === 0 || params.bytes.byteLength > MAX_MIRROR_IMAGE_BYTES) return;

  const mem = getPosterMemory();
  const prevExisting = mem.get(params.posterKey);
  const effectiveKind: AxisPosterKind = prevExisting?.kind ?? params.kind ?? "cover";
  const targetKey =
    prevExisting || !params.detailPath
      ? params.posterKey
      : buildAxisPosterKey({ detailPath: params.detailPath, kind: effectiveKind });
  if (!isValidAxisPosterKey(targetKey)) return;

  if (mem.get(targetKey)?.mirroredUrl) return;

  const inFlight = getMirrorInFlight();
  if (inFlight.has(targetKey)) return;
  inFlight.add(targetKey);

  void (async () => {
    try {
      const ext = extensionForImageContentType(params.contentType);
      const objectKey = `axis-posters/${targetKey}.${ext}`;
      const mirroredUrl =
        (await uploadPosterToR2(objectKey, params.bytes, params.contentType)) ??
        (await uploadPosterToSupabaseStorage(objectKey, params.bytes, params.contentType));

      if (!mirroredUrl) return;

      const prev = mem.get(targetKey);
      const next: AxisPosterAssetRecord = {
        posterKey: targetKey,
        subjectId: prev?.subjectId ?? params.subjectId ?? null,
        detailPath: prev?.detailPath ?? params.detailPath ?? null,
        kind: prev?.kind ?? effectiveKind,
        mirroredUrl,
        sourceUrl: params.sourceUrl ?? prev?.sourceUrl ?? null,
        contentType: params.contentType,
        updatedAtMs: Date.now(),
      };
      mem.set(targetKey, next);
      schedulePosterDbUpsert(next);
    } finally {
      inFlight.delete(targetKey);
    }
  })();
}

/** Test-only helper to inspect/reset Axis DB poster memory cleanly. */
export function resetAxisPosterMemoryForTests(): void {
  getPosterMemory().clear();
  getMirrorInFlight().clear();
  pendingPosterUpserts.clear();
  if (posterFlushTimer) {
    clearTimeout(posterFlushTimer);
    posterFlushTimer = null;
  }
}

/** Test-only helper to seed a mirrored poster URL in memory. */
export function seedAxisPosterAssetForTests(record: AxisPosterAssetRecord): void {
  getPosterMemory().set(record.posterKey, record);
}
