// Isomorphic Bunny.net Pull Zone CDN & Cloudflare Image Resizing (WebP/AVIF) utilities.
// Safe to import in both browser components and server/edge runtimes.
// Only rewrites public, cacheable static assets (/assets/*, /images/*, /favicon.*, /api/yocinema/image)
// and public movie cover images. Never rewrites auth, account, payment, download, or streaming URLs.

export type PublicCdnRuntimeConfig = {
  origin: string | null;
  failed?: boolean;
  cfImageResizing?: boolean;
  cfImageResizingFailed?: boolean;
};

declare global {
  interface Window {
    __MOVIESTREAM_CDN__?: PublicCdnRuntimeConfig;
  }
}

export const COVER_IMAGE_WIDTHS = [240, 360, 480, 640] as const;
export const POSTER_IMAGE_WIDTHS = [320, 480, 640] as const;
export const HERO_IMAGE_WIDTHS = [640, 960, 1280, 1600] as const;

export const COVER_IMAGE_SIZES = "(max-width: 640px) 46vw, (max-width: 1024px) 24vw, 220px";
export const POSTER_IMAGE_SIZES = "(max-width: 640px) 176px, (max-width: 768px) 224px, 300px";
export const HERO_IMAGE_SIZES = "100vw";

export type CloudflareImageOptions = {
  width: number;
  quality?: number | undefined;
  fit?: "cover" | "scale-down" | "contain" | undefined;
  format?: "auto" | "avif" | "webp" | undefined;
  dpr?: number | undefined;
  enabled?: boolean | undefined;
  cdnOrigin?: string | null | undefined;
};

export type ResponsiveImagePreset = "cover" | "poster" | "hero";

export type ResponsiveImageProps = {
  src: string;
  srcSet?: string | undefined;
  sizes: string;
};

const CDN_STATIC_EXT_RE = /\.(?:css|js|mjs|svg|ico|png|jpe?g|webp|avif|gif|woff2?|ttf|eot)$/i;
const PRIVATE_OR_LOCAL_HOST_RE =
  /^(?:localhost|127\.0\.0\.1|::1|\[::1\]|0\.0\.0\.0|169\.254\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)$/i;
// Bunny Stream video-delivery zones (vz-*.b-cdn.net) only serve HLS video libraries, never web Pull Zone assets/posters.
const BUNNY_VIDEO_STREAM_ZONE_RE = /^vz-[a-z0-9-]+\.b-cdn\.net$/i;
const CF_IMAGE_PREFIX_RE = /^\/cdn-cgi\/image\/[^/]+\/(.+)$/;

function stripOuterQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Validates and normalizes `BUNNY_CDN_URL` into a strict public HTTPS origin (no trailing slash).
 * Accepts either a bare hostname (`movieroom.b-cdn.net`) or full HTTPS URL (`https://movieroom.b-cdn.net/`).
 * Rejects non-HTTPS schemes, credentials, and loopback/private/link-local hosts.
 */
export function normalizeBunnyCdnOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = stripOuterQuotes(raw).replace(/\/+$/, "");
  if (!cleaned) return null;

  // Reject explicit non-https schemes (http:, javascript:, data:, etc.)
  if (/^[a-z][a-z0-9+.-]*:/i.test(cleaned) && !/^https:\/\//i.test(cleaned)) {
    return null;
  }

  const candidate = /^https:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || !host.includes(".")) return null;
    if (PRIVATE_OR_LOCAL_HOST_RE.test(host) || host.endsWith(".local")) return null;
    if (BUNNY_VIDEO_STREAM_ZONE_RE.test(host)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Resolves the active Bunny CDN origin consistently across SSR and client hydration.
 * - Server: reads `BUNNY_CDN_URL` from `envOverride` or `process.env`.
 * - Browser: reads `window.__MOVIESTREAM_CDN__?.origin` injected during SSR.
 */
export function getBunnyCdnOrigin(
  envOverride?: Record<string, string | undefined>,
): string | null {
  if (typeof window === "undefined") {
    const source = envOverride ?? (typeof process !== "undefined" ? process.env : undefined);
    return normalizeBunnyCdnOrigin(source?.["BUNNY_CDN_URL"]);
  }
  return normalizeBunnyCdnOrigin(window.__MOVIESTREAM_CDN__?.origin);
}

/**
 * Returns true when Cloudflare Image Resizing (`/cdn-cgi/image/...`) is active in this environment.
 * Consistently synchronized between SSR and client hydration via `window.__MOVIESTREAM_CDN__`.
 */
export function isCloudflareImageResizingEnabled(
  override?: boolean,
  envOverride?: Record<string, string | undefined>,
): boolean {
  if (typeof override === "boolean") return override;
  if (typeof window === "undefined") {
    const source = envOverride ?? (typeof process !== "undefined" ? process.env : undefined);
    const raw = (
      source?.["CLOUDFLARE_IMAGE_RESIZING"] ??
      source?.["VITE_CLOUDFLARE_IMAGE_RESIZING"] ??
      ""
    )
      .trim()
      .toLowerCase();
    return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
  }
  if (window.__MOVIESTREAM_CDN__?.cfImageResizingFailed) {
    return false;
  }
  return Boolean(window.__MOVIESTREAM_CDN__?.cfImageResizing);
}

/** Marks the CDN as degraded in the current browser session after a core asset load failure. */
export function markBunnyCdnFailed(): void {
  if (typeof window === "undefined") return;
  window.__MOVIESTREAM_CDN__ = {
    ...window.__MOVIESTREAM_CDN__,
    origin: window.__MOVIESTREAM_CDN__?.origin ?? null,
    failed: true,
  };
}

/** Marks Cloudflare Image Resizing as unavailable in the current session after a transform failure. */
export function markCloudflareImageResizingFailed(): void {
  if (typeof window === "undefined") return;
  window.__MOVIESTREAM_CDN__ = {
    ...window.__MOVIESTREAM_CDN__,
    origin: window.__MOVIESTREAM_CDN__?.origin ?? null,
    cfImageResizingFailed: true,
  };
}

/**
 * Returns true ONLY for public, cacheable static/image paths on our own Vercel origin.
 * Never matches private/auth/payment/download/streaming routes or Vite dev-only modules.
 */
export function isCdnEligiblePath(pathOrUrl: string | null | undefined): boolean {
  if (!pathOrUrl) return false;
  const trimmed = pathOrUrl.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return false;

  const pathname = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (!pathname || pathname.includes("..")) return false;

  // Never route Vite dev-only internal modules or server functions through the CDN
  if (
    pathname.startsWith("/_serverFn") ||
    pathname.startsWith("/@") ||
    pathname.startsWith("/src/") ||
    pathname.startsWith("/node_modules/")
  ) {
    return false;
  }

  // Under /api/, ONLY the public poster/thumbnail image proxies are CDN-cacheable
  if (pathname.startsWith("/api/")) {
    return pathname === "/api/yocinema/image" || pathname === "/api/yocinema-axis/poster";
  }

  if (pathname.startsWith("/assets/") || pathname.startsWith("/images/")) {
    return true;
  }
  if (pathname === "/favicon.svg" || pathname === "/favicon.ico") {
    return true;
  }
  return CDN_STATIC_EXT_RE.test(pathname);
}

/**
 * Returns true if the URL is safe to pass through Cloudflare Image Resizing (`/cdn-cgi/image/...`).
 * Accepts public same-origin image paths (`/images/*`, `/api/yocinema/image*`) and public HTTPS
 * movie cover URLs while rejecting `data:`, `blob:`, private hosts, and non-image API routes.
 */
export function isCloudflareResizableImageUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/cdn-cgi/image/")) return false;
  if (trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return false;

  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return isCdnEligiblePath(trimmed) && !trimmed.toLowerCase().endsWith(".svg");
  }

  if (/^https:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) return false;
      const host = parsed.hostname.toLowerCase();
      if (!host || !host.includes(".") || PRIVATE_OR_LOCAL_HOST_RE.test(host) || host.endsWith(".local")) {
        return false;
      }
      if (parsed.pathname.toLowerCase().endsWith(".svg")) return false;
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Rewrites a public, cacheable same-origin static/image path through `BUNNY_CDN_URL` when configured.
 * Leaves external URLs (e.g. YoCinema streams, TMDB, Supabase Storage) and private/API URLs untouched.
 */
export function toCdnAssetUrl(
  rawUrl: string | null | undefined,
  cdnOrigin?: string | null,
): string {
  if (!rawUrl) return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";

  const origin =
    cdnOrigin !== undefined ? normalizeBunnyCdnOrigin(cdnOrigin) : getBunnyCdnOrigin();
  if (!origin) return trimmed;

  if (isCdnEligiblePath(trimmed)) {
    return `${origin}${trimmed}`;
  }

  return trimmed;
}

/**
 * Transforms a movie/series cover image URL into a Cloudflare Image Resizing URL
 * (`/cdn-cgi/image/width=...,quality=...,format=auto,fit=cover,metadata=none,onerror=redirect/...`)
 * that automatically serves WebP or AVIF based on browser `Accept` headers and device width.
 * Safely returns the direct/CDN asset URL when Cloudflare Image Resizing is disabled or inapplicable.
 */
export function toCloudflareImageUrl(
  rawUrl: string | null | undefined,
  options: CloudflareImageOptions,
): string {
  if (!rawUrl) return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";

  const enabled = isCloudflareImageResizingEnabled(options.enabled);
  if (!enabled || !isCloudflareResizableImageUrl(trimmed)) {
    return toCdnAssetUrl(trimmed, options.cdnOrigin);
  }

  const width = Math.max(64, Math.min(2400, Math.round(options.width)));
  const quality = Math.max(40, Math.min(95, Math.round(options.quality ?? 80)));
  const fit = options.fit ?? "cover";
  const format = options.format ?? "auto";

  const directives = [
    `width=${width}`,
    `quality=${quality}`,
    `format=${format}`,
    `fit=${fit}`,
    "metadata=none",
    "onerror=redirect",
  ];
  if (options.dpr && options.dpr > 1) {
    directives.push(`dpr=${Math.min(3, Math.round(options.dpr))}`);
  }

  // Strip a single leading slash for same-origin paths so Cloudflare sees `/cdn-cgi/image/<opts>/images/...`
  const sourcePart = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
  return `/cdn-cgi/image/${directives.join(",")}/${sourcePart}`;
}

/**
 * Unwraps a `/cdn-cgi/image/<directives>/<source>` URL back to its original direct path or HTTPS URL.
 */
export function stripCloudflareImagePrefix(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "";
  const trimmed = rawUrl.trim();
  const match = CF_IMAGE_PREFIX_RE.exec(trimmed);
  if (!match?.[1]) return trimmed;
  const inner = match[1];
  if (/^https?:\/\//i.test(inner)) return inner;
  return inner.startsWith("/") ? inner : `/${inner}`;
}

/**
 * Builds responsive `{ src, srcSet, sizes }` attributes for movie/series cover art and hero backdrops.
 * When Cloudflare Image Resizing is active, emits multi-width `srcSet` candidates with `format=auto`
 * so mobile, tablet, and desktop screens download optimally sized WebP/AVIF covers.
 */
const TMDB_SIZE_PATH_RE = /^(https:\/\/image\.tmdb\.org\/t\/p\/)(?:original|w(?:780|1280))(\/.+)$/i;

function optimizeDirectExternalImageUrl(
  rawUrl: string,
  preset: ResponsiveImagePreset,
  dataSaver = false,
): string {
  const match = TMDB_SIZE_PATH_RE.exec(rawUrl.trim());
  if (!match?.[1] || !match[2]) return rawUrl;
  const targetSize = dataSaver
    ? preset === "hero"
      ? "w780"
      : preset === "poster"
        ? "w342"
        : "w185"
    : preset === "hero"
      ? "w1280"
      : preset === "poster"
        ? "w500"
        : "w342";
  // Preserve w780 only when preset is hero (upgrade avoided, downscale safe)
  if (!dataSaver && preset === "hero" && /\/w780\//i.test(rawUrl)) return rawUrl;
  return `${match[1]}${targetSize}${match[2]}`;
}

export function buildResponsiveImageProps(
  rawUrl: string | null | undefined,
  preset: ResponsiveImagePreset,
  options?: {
    enabled?: boolean | undefined;
    cdnOrigin?: string | null | undefined;
    dataSaver?: boolean | undefined;
  },
): ResponsiveImageProps {
  const sizes =
    preset === "hero"
      ? HERO_IMAGE_SIZES
      : preset === "poster"
        ? POSTER_IMAGE_SIZES
        : COVER_IMAGE_SIZES;

  if (!rawUrl || !rawUrl.trim()) {
    return { src: "", sizes };
  }

  const dataSaver = Boolean(options?.dataSaver);
  const enabled = isCloudflareImageResizingEnabled(options?.enabled);
  const widths = dataSaver
    ? preset === "hero"
      ? ([480, 640, 960] as const)
      : preset === "poster"
        ? ([240, 320, 480] as const)
        : ([180, 240, 320] as const)
    : preset === "hero"
      ? HERO_IMAGE_WIDTHS
      : preset === "poster"
        ? POSTER_IMAGE_WIDTHS
        : COVER_IMAGE_WIDTHS;
  const quality = dataSaver ? 62 : preset === "hero" ? 82 : 80;
  const defaultWidth = dataSaver
    ? preset === "hero"
      ? 640
      : preset === "poster"
        ? 320
        : 240
    : preset === "hero"
      ? 1280
      : preset === "poster"
        ? 480
        : 360;

  if (!enabled || !isCloudflareResizableImageUrl(rawUrl)) {
    return {
      src: toCdnAssetUrl(
        optimizeDirectExternalImageUrl(rawUrl, preset, dataSaver),
        options?.cdnOrigin,
      ),
      srcSet: undefined,
      sizes,
    };
  }

  const src = toCloudflareImageUrl(rawUrl, {
    width: defaultWidth,
    quality,
    format: "auto",
    fit: "cover",
    enabled: true,
    cdnOrigin: options?.cdnOrigin,
  });

  const srcSet = widths
    .map(
      (w) =>
        `${toCloudflareImageUrl(rawUrl, {
          width: w,
          quality,
          format: "auto",
          fit: "cover",
          enabled: true,
          cdnOrigin: options?.cdnOrigin,
        })} ${w}w`,
    )
    .join(", ");

  return { src, srcSet, sizes };
}

/**
 * Strips the Bunny CDN origin prefix to recover the direct Vercel origin path for automatic fallback.
 */
export function stripCdnOrigin(
  rawUrl: string | null | undefined,
  cdnOrigin?: string | null,
): string {
  if (!rawUrl) return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";

  const origin =
    cdnOrigin !== undefined ? normalizeBunnyCdnOrigin(cdnOrigin) : getBunnyCdnOrigin();
  if (!origin) return trimmed;

  if (trimmed.startsWith(`${origin}/`)) {
    return trimmed.slice(origin.length);
  }
  return trimmed;
}

/**
 * Builds an ordered, deduplicated list of image candidate URLs.
 * When `BUNNY_CDN_URL` is configured, each CDN-eligible path tries Bunny CDN first
 * and immediately includes the direct Vercel origin path next for automatic fallback.
 */
export function buildImageCandidateUrls(
  rawUrls: Array<string | null | undefined>,
  cdnOrigin?: string | null,
): string[] {
  const origin =
    cdnOrigin !== undefined ? normalizeBunnyCdnOrigin(cdnOrigin) : getBunnyCdnOrigin();
  const list: string[] = [];
  const pushUnique = (u: string) => {
    if (u && !list.includes(u)) list.push(u);
  };

  for (const raw of rawUrls) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;

    if (origin && isCdnEligiblePath(trimmed)) {
      pushUnique(`${origin}${trimmed}`);
      pushUnique(trimmed);
    } else if (origin && trimmed.startsWith(`${origin}/`)) {
      const originPath = trimmed.slice(origin.length);
      pushUnique(trimmed);
      if (isCdnEligiblePath(originPath)) {
        pushUnique(originPath);
      }
    } else {
      pushUnique(trimmed);
    }
  }

  return list;
}

/**
 * Handles `onError` on an `<img>` element with multi-step fallback:
 * 1) If the failed URL was served via Cloudflare Image Resizing (`/cdn-cgi/image/...`), clear `srcset`
 *    and retry the unwrapped direct/CDN image URL.
 * 2) If the failed URL was served from Bunny CDN, retry the direct Vercel origin path.
 * 3) Otherwise advance through optional secondary fallback URLs (each also supporting origin fallback).
 * Returns true if a fallback URL was applied, false if all options are exhausted.
 */
export function applyCdnImageFallback(
  img: HTMLImageElement,
  secondaryUrls: Array<string | null | undefined> = [],
): boolean {
  const origin = getBunnyCdnOrigin();
  const currentAttr = img.getAttribute("src") || img.src || "";
  const tried = new Set((img.dataset["cdnTried"] || "").split("|").filter(Boolean));
  if (currentAttr) tried.add(currentAttr);

  const nextCandidates: string[] = [];
  if (currentAttr.startsWith("/cdn-cgi/image/")) {
    img.removeAttribute("srcset");
    nextCandidates.push(stripCloudflareImagePrefix(currentAttr));
  }
  if (origin && currentAttr.startsWith(`${origin}/`)) {
    nextCandidates.push(currentAttr.slice(origin.length));
  }
  for (const cand of buildImageCandidateUrls(secondaryUrls, origin)) {
    nextCandidates.push(cand);
  }

  for (const next of nextCandidates) {
    if (!next || tried.has(next)) continue;
    tried.add(next);
    img.dataset["cdnTried"] = Array.from(tried).join("|");
    img.src = next;
    return true;
  }

  return false;
}

/**
 * Builds the public ID-bound poster fallback endpoint URL (`/api/poster`) used
 * when a movie or series has no verified poster URL or its primary CDN poster fails to load.
 * Always includes canonical `id`, `vj`, and cache version `v=2` to prevent browser/CDN
 * caches from colliding across distinct movies.
 */
export function buildPosterFallbackUrl(params: {
  id?: string | null | undefined;
  title?: string | null | undefined;
  year?: number | null | undefined;
  vj?: string | null | undefined;
  kind?: "movie" | "series" | undefined;
}): string | null {
  const title = params.title?.trim();
  if (!title) return null;
  const search = new URLSearchParams();
  search.set("v", "2");
  if (params.id && /^[0-9a-f-]{36}$/i.test(params.id.trim())) {
    search.set("id", params.id.trim());
  }
  search.set("title", title.slice(0, 140));
  if (params.year && Number.isFinite(params.year) && params.year >= 1900 && params.year <= 2100) {
    search.set("year", String(Math.round(params.year)));
  }
  const vj = params.vj?.trim();
  if (vj) {
    search.set("vj", vj.slice(0, 60));
  }
  search.set("kind", params.kind === "series" ? "series" : "movie");
  return `/api/poster?${search.toString()}`;
}
