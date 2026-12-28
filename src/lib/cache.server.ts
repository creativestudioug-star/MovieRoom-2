// Server-side multi-tier LRU + Stale-While-Revalidate (SWR) cache with:
// - L1 bounded in-memory LRU + SWR + in-flight request deduplication (always active)
// - Optional L2 Upstash REST Redis backing (zero-dependency fetch, auto-enabled only if configured)
// - Atomic catalog version epoch for instant cache invalidation & deterministic ETag generation
//
// SECURITY: Never store private per-user data, auth tokens, payment status,
// subscription status, or expiring/signed stream URLs in this cache.

import crypto from "node:crypto";
import { getServerEnv } from "./env.server";

export type CacheStats = {
  hits: number;
  staleHits: number;
  staleFallbacks: number;
  redisHits: number;
  misses: number;
  deduped: number;
  failedLoads: number;
  hitRate: number;
  avgLoadMs: number;
  entries: number;
  version: number;
  redisEnabled: boolean;
};

type CacheEntry<T> = {
  value: T;
  freshUntil: number;
  staleUntil: number;
  bytes: number;
};

export type SwrOptions = {
  /** Fresh TTL in milliseconds (returned immediately without revalidation). */
  ttlMs: number;
  /** Additional stale-while-revalidate window in milliseconds. Defaults to 4x ttlMs. */
  staleTtlMs?: number;
  /** Optional approximate byte size (used when maxBytes is configured). */
  estimateBytes?: (value: unknown) => number;
  /** Allow mirroring JSON-serializable public entries to optional L2 Redis (default true for catalogCache). */
  allowDistributed?: boolean;
  /**
   * When true, preserves and returns the last successful cached snapshot if an upstream refresh
   * fails after the stale window has expired, rather than throwing or blanking the catalogue.
   */
  fallbackToStaleOnError?: boolean;
};

type RedisRestConfig = {
  url: string;
  token: string;
};

function resolveOptionalRedisConfig(): RedisRestConfig | null {
  const rawUrl = getServerEnv("UPSTASH_REDIS_REST_URL");
  const token = getServerEnv("UPSTASH_REDIS_REST_TOKEN");
  if (!rawUrl || !token) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    return { url: parsed.origin + parsed.pathname.replace(/\/$/, ""), token };
  } catch {
    return null;
  }
}

type RedisEnvelope<T> = {
  __msCache: 1;
  v: T;
};

async function redisRestGet<T>(cfg: RedisRestConfig, key: string): Promise<T | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(cfg.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        Connection: "keep-alive",
      },
      body: JSON.stringify(["GET", key]),
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { result?: unknown };
    if (typeof body.result !== "string" || body.result.length === 0) return undefined;
    const parsed = JSON.parse(body.result) as Partial<RedisEnvelope<T>> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.__msCache !== 1 ||
      !("v" in parsed)
    ) {
      return undefined;
    }
    return parsed.v as T;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function redisRestSet(cfg: RedisRestConfig, key: string, value: unknown, ttlSec: number): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const envelope: RedisEnvelope<unknown> = { __msCache: 1, v: value };
    const serialized = JSON.stringify(envelope);
    if (serialized.length > 768 * 1024) return;
    await fetch(cfg.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        Connection: "keep-alive",
      },
      body: JSON.stringify(["SET", key, serialized, "EX", Math.max(5, Math.floor(ttlSec))]),
      signal: controller.signal,
    }).catch(() => {});
  } catch {
    // Distributed cache failures must never break request handling
  } finally {
    clearTimeout(timer);
  }
}

export class ServerSwrCache {
  private readonly store = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly namespace: string;
  private readonly allowDistributedByDefault: boolean;
  private totalBytes = 0;
  private version = 1;
  private stats = {
    hits: 0,
    staleHits: 0,
    staleFallbacks: 0,
    redisHits: 0,
    misses: 0,
    deduped: 0,
    failedLoads: 0,
    totalLoadMs: 0,
    loadSamples: 0,
  };

  constructor(
    opts: {
      maxEntries?: number;
      maxBytes?: number;
      namespace?: string;
      allowDistributed?: boolean;
    } = {},
  ) {
    this.maxEntries = opts.maxEntries ?? 250;
    this.maxBytes = opts.maxBytes ?? 64 * 1024 * 1024;
    this.namespace = opts.namespace ?? "ms";
    this.allowDistributedByDefault = opts.allowDistributed ?? false;
  }

  getVersion(): number {
    return this.version;
  }

  getStats(): CacheStats {
    const totalServedFromCache =
      this.stats.hits + this.stats.staleHits + this.stats.staleFallbacks + this.stats.redisHits + this.stats.deduped;
    const totalLookups = totalServedFromCache + this.stats.misses;
    return {
      hits: this.stats.hits,
      staleHits: this.stats.staleHits,
      staleFallbacks: this.stats.staleFallbacks,
      redisHits: this.stats.redisHits,
      misses: this.stats.misses,
      deduped: this.stats.deduped,
      failedLoads: this.stats.failedLoads,
      hitRate: totalLookups > 0 ? Math.round((totalServedFromCache / totalLookups) * 1000) / 10 : 0,
      avgLoadMs:
        this.stats.loadSamples > 0
          ? Math.round(this.stats.totalLoadMs / this.stats.loadSamples)
          : 0,
      entries: this.store.size,
      version: this.version,
      redisEnabled: Boolean(this.allowDistributedByDefault && resolveOptionalRedisConfig()),
    };
  }

  private evictIfNeeded(incomingBytes: number) {
    while (
      this.store.size > 0 &&
      (this.store.size >= this.maxEntries || this.totalBytes + incomingBytes > this.maxBytes)
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      const old = this.store.get(oldestKey);
      if (old) this.totalBytes = Math.max(0, this.totalBytes - old.bytes);
      this.store.delete(oldestKey);
    }
  }

  private setEntry<T>(key: string, value: T, opts: SwrOptions) {
    const now = Date.now();
    const bytes = opts.estimateBytes ? opts.estimateBytes(value) : 1024;
    if (bytes > this.maxBytes) return;

    const existing = this.store.get(key);
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
      this.store.delete(key);
    }

    this.evictIfNeeded(bytes);

    const staleWindow = opts.staleTtlMs ?? opts.ttlMs * 4;
    this.store.set(key, {
      value,
      freshUntil: now + opts.ttlMs,
      staleUntil: now + opts.ttlMs + staleWindow,
      bytes,
    });
    this.totalBytes += bytes;
  }

  /** Directly updates L1 (and optional L2 Redis) with a verified fresh snapshot without invalidating readers. */
  set<T>(key: string, value: T, opts: SwrOptions) {
    this.setEntry(key, value, opts);
    const useRedis = opts.allowDistributed ?? this.allowDistributedByDefault;
    const redisCfg = useRedis ? resolveOptionalRedisConfig() : null;
    if (redisCfg) {
      const ttlSec = Math.ceil((opts.ttlMs + (opts.staleTtlMs ?? opts.ttlMs * 4)) / 1000);
      void redisRestSet(redisCfg, this.redisKey(key), value, ttlSec);
    }
  }

  private touch(key: string, entry: CacheEntry<unknown>) {
    // Move to most-recently-used position in Map insertion order
    this.store.delete(key);
    this.store.set(key, entry);
  }

  private redisKey(key: string): string {
    return `${this.namespace}:r2:v${this.version}:${key}`;
  }

  async getOrLoad<T>(key: string, loader: () => Promise<T>, opts: SwrOptions): Promise<T> {
    const now = Date.now();
    const existing = this.store.get(key) as CacheEntry<T> | undefined;
    const isWorkersRuntime =
      typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";

    if (existing && now < existing.freshUntil) {
      this.stats.hits++;
      this.touch(key, existing);
      return existing.value;
    }

    const useRedis = opts.allowDistributed ?? this.allowDistributedByDefault;
    const redisCfg = useRedis ? resolveOptionalRedisConfig() : null;

    if (existing && now < existing.staleUntil) {
      this.stats.staleHits++;
      this.touch(key, existing);
      // On Node.js, revalidate asynchronously in the background without blocking this request.
      // On Cloudflare Workers / workerd, unawaited background I/O across request contexts is disallowed.
      if (!isWorkersRuntime && !this.inFlight.has(key)) {
        const bgStarted = Date.now();
        const bg = loader()
          .then((fresh) => {
            this.stats.totalLoadMs += Date.now() - bgStarted;
            this.stats.loadSamples++;
            this.setEntry(key, fresh, opts);
            if (redisCfg) {
              const ttlSec = Math.ceil((opts.ttlMs + (opts.staleTtlMs ?? opts.ttlMs * 4)) / 1000);
              void redisRestSet(redisCfg, this.redisKey(key), fresh, ttlSec);
            }
            return fresh;
          })
          .catch(() => {
            this.stats.failedLoads++;
            return existing.value;
          })
          .finally(() => {
            this.inFlight.delete(key);
          });
        this.inFlight.set(key, bg);
      }
      return existing.value;
    }

    if (!isWorkersRuntime) {
      const pending = this.inFlight.get(key) as Promise<T> | undefined;
      if (pending) {
        this.stats.deduped++;
        return pending;
      }
    }

    const loadVersion = this.version;
    const promise = (async () => {
      // Optional L2 distributed lookup on L1 miss (only when Redis env is configured)
      if (redisCfg) {
        const fromRedis = await redisRestGet<T>(redisCfg, this.redisKey(key));
        if (fromRedis !== undefined) {
          this.stats.redisHits++;
          if (this.version === loadVersion) {
            this.setEntry(key, fromRedis, opts);
          }
          return fromRedis;
        }
      }

      this.stats.misses++;
      const loadStarted = Date.now();
      try {
        const value = await loader();
        this.stats.totalLoadMs += Date.now() - loadStarted;
        this.stats.loadSamples++;
        if (this.version === loadVersion) {
          this.setEntry(key, value, opts);
          if (redisCfg) {
            const ttlSec = Math.ceil((opts.ttlMs + (opts.staleTtlMs ?? opts.ttlMs * 4)) / 1000);
            void redisRestSet(redisCfg, this.redisKey(key), value, ttlSec);
          }
        }
        return value;
      } catch (err) {
        this.stats.failedLoads++;
        if (opts.fallbackToStaleOnError && existing !== undefined) {
          this.stats.staleFallbacks++;
          // Preserve last successful snapshot with a short cooldown window before retrying upstream
          this.setEntry(key, existing.value, {
            ...opts,
            ttlMs: Math.min(opts.ttlMs, 30_000),
            staleTtlMs: Math.max(opts.staleTtlMs ?? opts.ttlMs * 4, 5 * 60_000),
          });
          return existing.value;
        }
        throw err;
      }
    })().finally(() => {
      if (!isWorkersRuntime) {
        this.inFlight.delete(key);
      }
    });

    if (!isWorkersRuntime) {
      this.inFlight.set(key, promise);
    }
    return promise;
  }

  invalidate(key: string) {
    const old = this.store.get(key);
    if (old) {
      this.totalBytes = Math.max(0, this.totalBytes - old.bytes);
      this.store.delete(key);
    }
  }

  invalidatePrefix(prefix: string) {
    for (const [k, entry] of this.store.entries()) {
      if (k.startsWith(prefix)) {
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
        this.store.delete(k);
      }
    }
  }

  clear() {
    this.version++;
    this.store.clear();
    this.totalBytes = 0;
  }
}

/** Deterministic weak ETag generator for JSON/text catalog responses. */
export function buildWeakEtag(payload: string | Buffer, version = 1): string {
  const digest = crypto.createHash("sha1").update(payload).digest("base64url").slice(0, 16);
  return `W/"v${version}-${digest}"`;
}

/** RFC 7232 weak ETag matcher supporting comma-separated If-None-Match headers and `*`. */
export function matchesIfNoneMatch(ifNoneMatchHeader: string | null, currentEtag: string): boolean {
  if (!ifNoneMatchHeader || !currentEtag) return false;
  const trimmed = ifNoneMatchHeader.trim();
  if (trimmed === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//i, "");
  const target = normalize(currentEtag);
  return trimmed.split(",").some((candidate) => normalize(candidate) === target);
}

const globalCaches = globalThis as unknown as {
  __msCatalogCache?: ServerSwrCache;
  __msImageProxyCache?: ServerSwrCache;
  __msPlayUrlCache?: ServerSwrCache;
  __msAdminStatsCache?: ServerSwrCache;
};

/** Shared server-side SWR cache for public catalogue data (movies, series, genres, categories, plans, search, facets). */
export const catalogCache = (globalCaches.__msCatalogCache ??= new ServerSwrCache({
  maxEntries: 500,
  maxBytes: 40 * 1024 * 1024,
  namespace: "ms:catalog",
  allowDistributed: true,
}));

/** Bounded LRU cache for hot proxied poster/backdrop images & redirect locations (max 2000 entries, 40 MB total). */
export const imageProxyCache = (globalCaches.__msImageProxyCache ??= new ServerSwrCache({
  maxEntries: 2000,
  maxBytes: 40 * 1024 * 1024,
  namespace: "ms:img",
  allowDistributed: false,
}));

/** Short-lived server-only cache for resolved YoCinema/Munowatch video CDN URLs (prevents repeated Hop-1 stalls across Range requests). */
export const playUrlCache = (globalCaches.__msPlayUrlCache ??= new ServerSwrCache({
  maxEntries: 500,
  maxBytes: 4 * 1024 * 1024,
  namespace: "ms:play",
  allowDistributed: false,
}));

/**
 * Short-TTL, memory-only server cache for aggregated admin dashboard summaries.
 * SECURITY: Strictly `allowDistributed: false` (never written to shared Redis) and always
 * gated behind `requireAdminAccess()` BEFORE lookup. Invalidated immediately on admin writes.
 */
export const adminStatsCache = (globalCaches.__msAdminStatsCache ??= new ServerSwrCache({
  maxEntries: 100,
  maxBytes: 8 * 1024 * 1024,
  namespace: "ms:admin-stats",
  allowDistributed: false,
}));

export function getCatalogCacheVersion(): number {
  return catalogCache.getVersion();
}

/** Invalidates short-lived admin overview/summary caches immediately after privileged mutations. */
export function invalidateAdminStatsCache() {
  adminStatsCache.clear();
}

const catalogClearListeners = new Set<() => void>();

/** Registers a callback invoked whenever `invalidateCatalogCache()` runs. */
export function onCatalogCacheInvalidate(listener: () => void): () => void {
  catalogClearListeners.add(listener);
  return () => catalogClearListeners.delete(listener);
}

/** Invalidates all public catalogue entries and stream metadata caches after admin mutations or catalog syncs. */
export function invalidateCatalogCache() {
  catalogCache.clear();
  playUrlCache.invalidatePrefix("stream-meta:");
  adminStatsCache.clear();
  for (const listener of catalogClearListeners) {
    try {
      listener();
    } catch {
      // never fail cache invalidation
    }
  }
}
