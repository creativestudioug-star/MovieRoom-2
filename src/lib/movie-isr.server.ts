// Server-only Incremental Static Regeneration (ISR) / Stale-While-Revalidate data layer.
// Provides:
// - Timed per-endpoint revalidation: 3600s (1h) for home rows, 86400s (24h) for movie details
// - Cache tags (`home-rows`, `movie-${id}`) with O(1) on-demand invalidation
// - In-flight promise deduplication across concurrent requests and render passes
// - Strict error safety: never caches failures/errors or null 404s; serves stale entries on transient failures
// - Canonical origin helper for server-rendered SEO tags
//
// SECURITY: Server-only module (*.server.ts). Never import in browser/client code.

import { catalogCache, onCatalogCacheInvalidate } from "./cache.server";
import { getPublicSiteOrigin, getServerEnv } from "./env.server";

export const HOME_REVALIDATE_SECONDS = 3600; // 1 hour
export const HOME_SWR_SECONDS = 86400; // 24 hours
export const MOVIE_REVALIDATE_SECONDS = 86400; // 24 hours
export const MOVIE_SWR_SECONDS = 604800; // 7 days

export const HOME_REVALIDATE_MS = HOME_REVALIDATE_SECONDS * 1000;
export const HOME_SWR_MS = HOME_SWR_SECONDS * 1000;
export const MOVIE_REVALIDATE_MS = MOVIE_REVALIDATE_SECONDS * 1000;
export const MOVIE_SWR_MS = MOVIE_SWR_SECONDS * 1000;

export const HOME_CACHE_TAG = "home-rows";
export const HOME_CACHE_CONTROL = `public, s-maxage=${HOME_REVALIDATE_SECONDS}, stale-while-revalidate=${HOME_SWR_SECONDS}`;
export const MOVIE_CACHE_CONTROL = `public, s-maxage=${MOVIE_REVALIDATE_SECONDS}, stale-while-revalidate=${MOVIE_SWR_SECONDS}`;

export const DEFAULT_CANONICAL_ORIGIN = "https://moviestream.uk";

export function movieCacheTag(id: string): string {
  return `movie-${id.trim()}`;
}

export function isAllowedRevalidationTag(tag: string): boolean {
  const cleaned = tag.trim();
  if (cleaned === HOME_CACHE_TAG) return true;
  return /^movie-[a-z0-9][a-z0-9_-]{0,159}$/i.test(cleaned);
}

/**
 * Resolves the canonical public origin for server-rendered SEO metadata (<link rel="canonical">, og:url).
 * Uses `PUBLIC_SITE_URL` / `VERCEL_PROJECT_PRODUCTION_URL` / request origin when non-local,
 * otherwise falls back to `https://moviestream.uk`.
 */
export function resolveCanonicalOrigin(request?: Request): string {
  const envPublic = getServerEnv("PUBLIC_SITE_URL") || getServerEnv("VERCEL_PROJECT_PRODUCTION_URL");
  if (envPublic) {
    const resolved = getPublicSiteOrigin(request);
    if (resolved && !/^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?$/i.test(resolved)) {
      return resolved.replace(/\/+$/, "");
    }
  }
  if (request) {
    const resolved = getPublicSiteOrigin(request);
    if (resolved && !/^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?$/i.test(resolved)) {
      return resolved.replace(/\/+$/, "");
    }
  }
  return DEFAULT_CANONICAL_ORIGIN;
}

export type IsrCacheEntry<T> = {
  value: T;
  createdAt: number;
  freshUntil: number;
  staleUntil: number;
  tags: string[];
};

export type IsrCacheStats = {
  hits: number;
  staleHits: number;
  staleFallbacks: number;
  misses: number;
  deduped: number;
  errors: number;
  invalidations: number;
  entries: number;
  trackedTags: number;
};

export type IsrLoadOptions<T> = {
  /** Cache key uniquely identifying the entry. */
  key: string;
  /** Fresh lifetime in seconds (e.g. 3600 for home, 86400 for movie detail). */
  revalidateSeconds: number;
  /** Additional stale-while-revalidate window in seconds. */
  staleWhileRevalidateSeconds: number;
  /** Cache tags attached for on-demand invalidation. */
  tags: readonly string[];
  /** Optional hook to extract additional tags from the loaded value (e.g. UUID + upstream ID). */
  deriveTags?: (value: T) => readonly string[];
  /** Return false to prevent caching null/empty/sentinel responses (e.g. movie not found). */
  shouldCache?: (value: T) => boolean;
  /** Background/fallback behavior on transient upstream error when a stale entry exists. Default true. */
  fallbackToStaleOnError?: boolean;
};

export class IsrTaggedStore {
  private readonly entries = new Map<string, IsrCacheEntry<unknown>>();
  private readonly tagIndex = new Map<string, Set<string>>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly maxEntries: number;
  private version = 1;
  private stats = {
    hits: 0,
    staleHits: 0,
    staleFallbacks: 0,
    misses: 0,
    deduped: 0,
    errors: 0,
    invalidations: 0,
  };

  constructor(maxEntries = 1500) {
    this.maxEntries = maxEntries;
  }

  getStats(): IsrCacheStats {
    return {
      ...this.stats,
      entries: this.entries.size,
      trackedTags: this.tagIndex.size,
    };
  }

  getVersion(): number {
    return this.version;
  }

  private removeEntry(key: string): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.entries.delete(key);
    for (const tag of existing.tags) {
      const set = this.tagIndex.get(tag);
      if (!set) continue;
      set.delete(key);
      if (set.size === 0) {
        this.tagIndex.delete(tag);
      }
    }
    return true;
  }

  private evictIfNeeded(): void {
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeEntry(oldestKey);
    }
  }

  private saveEntry<T>(
    key: string,
    value: T,
    opts: IsrLoadOptions<T>,
  ): void {
    const now = Date.now();
    this.removeEntry(key);
    this.evictIfNeeded();

    const tagSet = new Set<string>();
    for (const t of opts.tags) {
      const trimmed = t.trim();
      if (trimmed) tagSet.add(trimmed);
    }
    if (opts.deriveTags) {
      for (const t of opts.deriveTags(value)) {
        const trimmed = t.trim();
        if (trimmed) tagSet.add(trimmed);
      }
    }
    const tags = [...tagSet];
    const freshMs = Math.max(1, opts.revalidateSeconds) * 1000;
    const swrMs = Math.max(0, opts.staleWhileRevalidateSeconds) * 1000;

    this.entries.set(key, {
      value,
      createdAt: now,
      freshUntil: now + freshMs,
      staleUntil: now + freshMs + swrMs,
      tags,
    });

    for (const tag of tags) {
      let set = this.tagIndex.get(tag);
      if (!set) {
        set = new Set();
        this.tagIndex.set(tag, set);
      }
      set.add(key);
    }
  }

  private touch(key: string, entry: IsrCacheEntry<unknown>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  async getOrLoad<T>(loader: () => Promise<T>, opts: IsrLoadOptions<T>): Promise<T> {
    const now = Date.now();
    const existing = this.entries.get(opts.key) as IsrCacheEntry<T> | undefined;
    const isWorkersRuntime =
      typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
    const shouldCache = opts.shouldCache ?? ((val: T) => val !== null && val !== undefined);
    const allowStaleFallback = opts.fallbackToStaleOnError ?? true;

    // 1. Fresh cache hit
    if (existing && now < existing.freshUntil) {
      this.stats.hits++;
      this.touch(opts.key, existing);
      return existing.value;
    }

    // 2. Within stale-while-revalidate window: serve stale immediately, refresh in background on Node
    if (existing && now < existing.staleUntil) {
      this.stats.staleHits++;
      this.touch(opts.key, existing);
      if (!isWorkersRuntime && !this.inFlight.has(opts.key)) {
        const startVersion = this.version;
        const bg = loader()
          .then((fresh) => {
            if (this.version === startVersion && shouldCache(fresh)) {
              this.saveEntry(opts.key, fresh, opts);
            }
            return fresh;
          })
          .catch(() => {
            // Do not overwrite or delete valid stale data on transient background failure
            this.stats.errors++;
            return existing.value;
          })
          .finally(() => {
            this.inFlight.delete(opts.key);
          });
        this.inFlight.set(opts.key, bg);
      }
      return existing.value;
    }

    // 3. Deduplicate concurrent identical fetches (metadata + render, or traffic spikes)
    if (!isWorkersRuntime) {
      const pending = this.inFlight.get(opts.key) as Promise<T> | undefined;
      if (pending) {
        this.stats.deduped++;
        return pending;
      }
    }

    const startVersion = this.version;
    const promise = (async () => {
      this.stats.misses++;
      try {
        const value = await loader();
        if (this.version === startVersion && shouldCache(value)) {
          this.saveEntry(opts.key, value, opts);
        }
        return value;
      } catch (err) {
        this.stats.errors++;
        if (allowStaleFallback && existing !== undefined) {
          this.stats.staleFallbacks++;
          // Keep stale snapshot alive briefly so retries don't stampede upstream
          this.entries.set(opts.key, {
            ...existing,
            freshUntil: Date.now() + 30_000,
            staleUntil: Date.now() + Math.max(300_000, opts.staleWhileRevalidateSeconds * 1000),
          });
          return existing.value;
        }
        // Never cache failed or error responses; rethrow so upstream failures stay visible
        throw err;
      }
    })().finally(() => {
      if (!isWorkersRuntime) {
        this.inFlight.delete(opts.key);
      }
    });

    if (!isWorkersRuntime) {
      this.inFlight.set(opts.key, promise);
    }
    return promise;
  }

  /** Invalidates all cached entries carrying the given tag and returns the number of removed keys. */
  revalidateTag(tag: string): number {
    const cleaned = tag.trim();
    const keys = this.tagIndex.get(cleaned);
    if (!keys || keys.size === 0) return 0;
    const snapshot = [...keys];
    let removed = 0;
    for (const key of snapshot) {
      if (this.removeEntry(key)) removed++;
    }
    this.stats.invalidations += removed;
    return removed;
  }

  /** Clears all entries and bumps epoch version so in-flight stale loads cannot repopulate. */
  clear(): void {
    this.version++;
    this.entries.clear();
    this.tagIndex.clear();
  }
}

const globalIsr = globalThis as unknown as {
  __msMovieIsrStore?: IsrTaggedStore;
  __msMovieIsrClearRegistered?: boolean;
};

export const movieIsrStore = (globalIsr.__msMovieIsrStore ??= new IsrTaggedStore(1500));

if (!globalIsr.__msMovieIsrClearRegistered) {
  globalIsr.__msMovieIsrClearRegistered = true;
  onCatalogCacheInvalidate(() => movieIsrStore.clear());
}

/** Invalidates a single cache tag across both the ISR store and underlying catalogCache entries. */
export function revalidateMovieIsrTag(tag: string): { tag: string; invalidatedKeys: number } {
  const cleaned = tag.trim();
  const invalidatedKeys = movieIsrStore.revalidateTag(cleaned);

  if (cleaned === HOME_CACHE_TAG) {
    catalogCache.invalidatePrefix("catalog:homepage:");
    catalogCache.invalidatePrefix("catalog:movies:slim:");
    catalogCache.invalidate("munowatch:live:dashboard:v3");
    catalogCache.invalidate("catalog:genres");
    catalogCache.invalidate("catalog:categories");
  } else if (cleaned.startsWith("movie-")) {
    const idOrSlug = cleaned.slice("movie-".length).trim();
    if (idOrSlug) {
      catalogCache.invalidate(`munowatch:live:movie-detail:v2:${idOrSlug}`);
      catalogCache.invalidate(`catalog:movie:v7:munowatch-live-v1:${idOrSlug}`);
      catalogCache.invalidate(`catalog:movie:v7:all:${idOrSlug}`);
      catalogCache.invalidate(`catalog:movie:v7:yocinema-only:${idOrSlug}`);
    }
  }

  return { tag: cleaned, invalidatedKeys };
}

/** Invalidates multiple cache tags in one call. */
export function revalidateMovieIsrTags(tags: readonly string[]): {
  invalidatedTags: string[];
  invalidatedKeys: number;
} {
  const unique = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  let total = 0;
  for (const tag of unique) {
    total += revalidateMovieIsrTag(tag).invalidatedKeys;
  }
  return { invalidatedTags: unique, invalidatedKeys: total };
}

/** Clears the entire ISR store (used when admin runs full catalog cache invalidation). */
export function clearMovieIsrCache(): void {
  movieIsrStore.clear();
}

/**
 * Loads and caches home/trending rows with ISR revalidation (3600s fresh / 86400s SWR)
 * tagged `home-rows`. Deduplicates concurrent requests and never caches failures.
 */
export async function getIsrHomeRows<T>(
  cacheScope: string,
  loader: () => Promise<T>,
  shouldCache?: (value: T) => boolean,
): Promise<T> {
  return movieIsrStore.getOrLoad(loader, {
    key: `isr:home:${cacheScope}`,
    revalidateSeconds: HOME_REVALIDATE_SECONDS,
    staleWhileRevalidateSeconds: HOME_SWR_SECONDS,
    tags: [HOME_CACHE_TAG],
    ...(shouldCache ? { shouldCache } : {}),
    fallbackToStaleOnError: true,
  });
}

/**
 * Loads and caches individual movie details with ISR revalidation (86400s fresh / 604800s SWR)
 * tagged `movie-${id}` (plus slug and upstream munowatch_id when present).
 * Never caches failed/error responses or missing `null` movies.
 */
export async function getIsrMovieBySlug<
  T extends { id?: string | null; slug?: string | null; munowatch_id?: string | null } | null,
>(
  cacheScope: string,
  slug: string,
  loader: () => Promise<T>,
): Promise<T> {
  const cleanSlug = slug.trim();
  const initialTags = [movieCacheTag(cleanSlug)];
  return movieIsrStore.getOrLoad(loader, {
    key: `isr:movie:${cacheScope}:${cleanSlug}`,
    revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
    staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
    tags: initialTags,
    deriveTags: (movie) => {
      if (!movie) return [];
      const extra: string[] = [];
      if (movie.id) extra.push(movieCacheTag(movie.id));
      if (movie.slug) extra.push(movieCacheTag(movie.slug));
      if (movie.munowatch_id) extra.push(movieCacheTag(movie.munowatch_id));
      return extra;
    },
    shouldCache: (movie) => movie !== null && movie !== undefined,
    fallbackToStaleOnError: true,
  });
}

/**
 * Returns the top trending movie slugs currently cached (used for build-time/warmup pre-rendering
 * without blocking or over-fetching the entire catalog).
 */
export function getCachedTopTrendingMovieSlugs(limit = 20): string[] {
  const snapshot = (
    movieIsrStore as unknown as {
      entries: Map<
        string,
        IsrCacheEntry<{
          featuredList?: Array<{ slug?: string }>;
          trending?: Array<{ slug?: string }>;
        }>
      >;
    }
  ).entries;
  for (const [key, entry] of snapshot.entries()) {
    if (!key.startsWith("isr:home:")) continue;
    const seen = new Set<string>();
    for (const item of [...(entry.value.featuredList ?? []), ...(entry.value.trending ?? [])]) {
      const slug = item?.slug?.trim();
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      if (seen.size >= limit) break;
    }
    return [...seen];
  }
  return [];
}
