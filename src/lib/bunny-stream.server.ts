// Server-side Bunny Stream playback URL builder, parser, validator, and token signer.
// SECURITY: Never import this module in client/browser code and never expose BUNNY_STREAM_API_KEY
// or BUNNY_STREAM_TOKEN_AUTH_KEY outside the server.
import crypto from "node:crypto";
import { getServerEnv } from "./env.server";

export const BUNNY_EMBED_ORIGIN = "https://player.mediadelivery.net";

const BUNNY_ALLOWED_EMBED_HOSTS = new Set([
  "player.mediadelivery.net",
  "iframe.mediadelivery.net",
]);

const BUNNY_LIBRARY_ID_RE = /^\d{1,15}$/;
const BUNNY_VIDEO_ID_RE = /^[a-z0-9][a-z0-9-]{6,63}$/i;

export type BunnyVideoRef = {
  libraryId: string;
  videoId: string;
};

export type BunnyMediaRowLike = {
  bunny_video_id?: string | null;
  video_url?: string | null;
};

export function isValidBunnyLibraryId(value: string | null | undefined): boolean {
  if (!value) return false;
  return BUNNY_LIBRARY_ID_RE.test(value.trim());
}

export function isValidBunnyVideoId(value: string | null | undefined): boolean {
  if (!value) return false;
  return BUNNY_VIDEO_ID_RE.test(value.trim());
}

/**
 * Parses an official Bunny Stream embed or play URL into `{ libraryId, videoId }`.
 * Accepts `https://player.mediadelivery.net/embed/{libraryId}/{videoId}` (and `/play/...`
 * or `iframe.mediadelivery.net`) and rejects all non-Bunny origins or malformed paths.
 */
export function parseBunnyEmbedUrl(raw: string | null | undefined): BunnyVideoRef | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (!BUNNY_ALLOWED_EMBED_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 3) return null;
    const [kind, libraryId, videoId] = segments;
    if (kind !== "embed" && kind !== "play") return null;
    if (!isValidBunnyLibraryId(libraryId) || !isValidBunnyVideoId(videoId)) return null;
    return { libraryId: libraryId!.trim(), videoId: videoId!.trim() };
  } catch {
    return null;
  }
}

/**
 * Canonical storage format saved on `media_sources.video_url` so a single shared database
 * stores both the per-title Bunny Library ID and Bunny Video ID without schema duplication.
 */
export function buildCanonicalBunnyEmbedUrl(libraryId: string, videoId: string): string {
  const lib = libraryId.trim();
  const vid = videoId.trim();
  if (!isValidBunnyLibraryId(lib) || !isValidBunnyVideoId(vid)) {
    throw new Error("Invalid Bunny Library ID or Bunny Video ID");
  }
  return `${BUNNY_EMBED_ORIGIN}/embed/${lib}/${vid}`;
}

const BUNNY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extracts a Bunny Stream video GUID from a Bunny Pull Zone URL
 * (e.g. `https://vz-xxxx.b-cdn.net/{videoId}/playlist.m3u8` or configured `cdnHostname`).
 */
export function parseBunnyCdnVideoId(
  raw: string | null | undefined,
  configuredCdnHostname?: string | null,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    const expectedHost = normalizeBunnyCdnHostname(configuredCdnHostname);
    const isBunnyHost =
      host.endsWith(".b-cdn.net") ||
      (expectedHost !== null && host === expectedHost);
    if (!isBunnyHost) return null;
    const segments = parsed.pathname.split("/").filter(Boolean);
    for (const seg of segments) {
      if (BUNNY_UUID_RE.test(seg)) return seg;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolves the Bunny Stream `{ libraryId, videoId }` from a `media_sources` row.
 * Supports:
 * 1. Explicit `bunny_video_id` paired with library ID embedded in `video_url` (per-title override).
 * 2. Explicit `bunny_video_id` paired with server default `BUNNY_STREAM_LIBRARY_ID`.
 * 3. Direct Bunny embed URL stored in `video_url`.
 * 4. Bunny Pull Zone CDN URL (`https://vz-*.b-cdn.net/{uuid}/...`) paired with `BUNNY_STREAM_LIBRARY_ID`.
 */
export function resolveBunnySourceFromMediaRow(
  src: BunnyMediaRowLike | null | undefined,
  defaultLibraryId: string | undefined = getServerEnv("BUNNY_STREAM_LIBRARY_ID"),
  configuredCdnHostname: string | undefined = getServerEnv("BUNNY_STREAM_CDN_HOSTNAME"),
): BunnyVideoRef | null {
  if (!src) return null;
  const parsedFromUrl = parseBunnyEmbedUrl(src.video_url);
  const rawVideoId = src.bunny_video_id?.trim() ?? "";
  const validVideoId = isValidBunnyVideoId(rawVideoId) ? rawVideoId : null;
  const fallbackLib = isValidBunnyLibraryId(defaultLibraryId) ? defaultLibraryId!.trim() : null;

  if (validVideoId) {
    const libraryId = parsedFromUrl?.libraryId ?? fallbackLib;
    if (!libraryId) return null;
    return { libraryId, videoId: validVideoId };
  }

  if (parsedFromUrl) {
    return parsedFromUrl;
  }

  if (fallbackLib) {
    const cdnVideoId = parseBunnyCdnVideoId(src.video_url, configuredCdnHostname);
    if (cdnVideoId) {
      return { libraryId: fallbackLib, videoId: cdnVideoId };
    }
  }

  return null;
}

/**
 * Computes Bunny Stream's official Embed View Token Authentication signature:
 * `SHA256_HEX(token_security_key + video_id + expiration_unix_seconds)`
 * Reference: https://docs.bunny.net/docs/stream-embed-token-authentication
 */
export function signBunnyEmbedToken(
  videoId: string,
  expiresUnixSec: number,
  tokenAuthKey: string,
): string {
  const vid = videoId.trim();
  if (!isValidBunnyVideoId(vid)) {
    throw new Error("Invalid Bunny Video ID");
  }
  const key = tokenAuthKey.trim();
  if (!key) {
    throw new Error("Missing Bunny Stream token authentication key");
  }
  const exp = Math.floor(expiresUnixSec);
  return crypto.createHash("sha256").update(`${key}${vid}${exp}`).digest("hex");
}

/**
 * Builds the official Bunny Media Player embed URL with optional server-signed token authentication,
 * resume timestamp (`t`), autoplay, responsive sizing, and preload parameters.
 */
export function buildBunnyEmbedPlaybackUrl(options: {
  libraryId: string;
  videoId: string;
  tokenAuthKey?: string | null;
  expiresUnixSec?: number;
  resumeSeconds?: number;
  autoplay?: boolean;
  preload?: boolean;
  responsive?: boolean;
  muted?: boolean;
}): string {
  const base = buildCanonicalBunnyEmbedUrl(options.libraryId, options.videoId);
  const params = new URLSearchParams();

  const key = options.tokenAuthKey?.trim();
  if (key) {
    const exp = Math.floor(options.expiresUnixSec ?? Math.floor(Date.now() / 1000) + 60 * 60 * 4);
    const token = signBunnyEmbedToken(options.videoId, exp, key);
    params.set("token", token);
    params.set("expires", String(exp));
  }

  params.set("autoplay", options.autoplay === false ? "false" : "true");
  params.set("preload", options.preload === false ? "false" : "true");
  params.set("responsive", options.responsive === false ? "false" : "true");
  if (options.muted) {
    params.set("muted", "true");
  }
  if (typeof options.resumeSeconds === "number" && Number.isFinite(options.resumeSeconds) && options.resumeSeconds >= 5) {
    params.set("t", String(Math.floor(options.resumeSeconds)));
  }

  return `${base}?${params.toString()}`;
}

export function normalizeBunnyCdnHostname(raw: string | null | undefined): string | null {
  const cleaned = raw
    ?.trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (!cleaned || !/^[a-z0-9.-]+$/i.test(cleaned) || !cleaned.includes(".")) {
    return null;
  }
  return cleaned.toLowerCase();
}

/**
 * Builds an optional Bunny Stream Pull Zone HLS/MP4 URL (`https://{cdn}/{videoId}/{fileName}`),
 * using Bunny Token Authentication (directory-scoped) when `tokenAuthKey` is configured.
 */
export function buildBunnySignedCdnUrl(options: {
  cdnHostname: string;
  videoId: string;
  fileName: string;
  tokenAuthKey?: string | null;
  expiresUnixSec?: number;
}): string | null {
  const host = normalizeBunnyCdnHostname(options.cdnHostname);
  const vid = options.videoId.trim();
  const file = options.fileName.trim().replace(/^\/+/, "");
  if (!host || !isValidBunnyVideoId(vid) || !file || file.includes("..")) {
    return null;
  }

  const key = options.tokenAuthKey?.trim();
  if (!key) {
    return `https://${host}/${vid}/${file}`;
  }

  const exp = Math.floor(options.expiresUnixSec ?? Math.floor(Date.now() / 1000) + 60 * 60 * 4);
  const tokenPath = `/${vid}/`;
  const hashableBase = `${key}${tokenPath}${exp}token_path=${tokenPath}`;
  const rawToken = crypto
    .createHash("sha256")
    .update(hashableBase)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");

  return `https://${host}/bcdn_token=${rawToken}&expires=${exp}&token_path=${encodeURIComponent(tokenPath)}/${vid}/${file}`;
}

export function getBunnyServerConfig(env: Record<string, string | undefined> = process.env): {
  defaultLibraryId: string | null;
  apiKey: string | null;
  cdnHostname: string | null;
  tokenAuthKey: string | null;
} {
  const rawLib = getServerEnv("BUNNY_STREAM_LIBRARY_ID", env);
  return {
    defaultLibraryId: isValidBunnyLibraryId(rawLib) ? rawLib!.trim() : null,
    apiKey: getServerEnv("BUNNY_STREAM_API_KEY", env) ?? null,
    cdnHostname: normalizeBunnyCdnHostname(getServerEnv("BUNNY_STREAM_CDN_HOSTNAME", env)),
    tokenAuthKey: getServerEnv("BUNNY_STREAM_TOKEN_AUTH_KEY", env) ?? null,
  };
}
