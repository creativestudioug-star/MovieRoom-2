// Server-only Munowatch API client, parsers, SSRF guards, and playback ticket signer.
// Never import this file into browser bundles.
import crypto from "node:crypto";
import { MUNOWATCH_API_DISCONNECTED } from "./catalog";
import { getServerEnv, readLocalEnvValue } from "./env.server";

const DEFAULT_MUNOWATCH_BASE_URL = "https://mumowatch.ai.studio";

export type MunowatchMediaType = "MOVIE" | "SERIES" | string;

export type MunowatchDashboardItem = {
  id: string | number;
  title: string;
  image?: string;
  vj?: string;
  quality?: string;
  duration?: string;
  media_type?: MunowatchMediaType;
  type?: MunowatchMediaType;
  is_series?: boolean;
  series_code?: string | number | null;
  section?: string;
  category_name?: string;
  description?: string;
  size?: string;
  timestamp?: string;
  playingurl?: string | null;
  streamurl?: string | null;
  release_year?: number | string | null;
  year?: number | string | null;
  release_date?: string | null;
  releaseDate?: string | null;
  released?: string | null;
  aired?: string | null;
  rating?: number;
  episode_count?: number;
  season_count?: number;
  language?: string;
};

export type MunowatchDashboardSection = {
  id?: string | number;
  name?: string;
  title?: string;
  category?: string;
  slug?: string;
  count?: number;
  items?: MunowatchDashboardItem[];
  movies?: MunowatchDashboardItem[];
};

export type MunowatchDashboardResponse = {
  sections?: MunowatchDashboardSection[];
  unique_movies?: number;
  movies?: MunowatchDashboardItem[];
  total?: number;
  timestamp?: string;
  stats?: Record<string, unknown>;
};

export type MunowatchMovieDetail = {
  id: string | number;
  paid?: unknown;
  subscriber?: unknown;
  title: string;
  series_title?: string | null;
  size?: string;
  timestamp?: string;
  series_code?: string | number | null;
  state?: unknown;
  ldur?: string | number | null;
  type?: MunowatchMediaType;
  category_id?: string | number | null;
  category_name?: string | null;
  playingurl?: string | null;
  description?: string | null;
  vj?: string | null;
  image?: string | null;
  duration?: string | number | null;
  streamurl?: string | null;
  media_type?: MunowatchMediaType;
  is_series?: boolean;
  season?: number | string;
  episode?: number | string;
  quality?: string | null;
  section?: string | null;
  release_year?: number | string | null;
  year?: number | string | null;
  release_date?: string | null;
  releaseDate?: string | null;
  released?: string | null;
  aired?: string | null;
};

export type MunowatchSeriesEpisode = {
  id: string | number;
  title?: string;
  season?: number | string;
  season_number?: number | string;
  episode?: number | string;
  episode_number?: number | string;
  series_code?: string | number | null;
  image?: string | null;
  vj?: string | null;
  duration?: string | number | null;
  size?: string | null;
  playingurl?: string | null;
  streamurl?: string | null;
  description?: string | null;
  timestamp?: string | null;
  release_year?: number | string | null;
  year?: number | string | null;
  release_date?: string | null;
  releaseDate?: string | null;
  aired?: string | null;
};

export type MunowatchSeriesSeason = {
  season?: number | string;
  season_number?: number | string;
  title?: string;
  series_code?: string | number | null;
  image?: string | null;
  vj?: string | null;
  count?: number;
  episodes?: MunowatchSeriesEpisode[];
};

export type MunowatchSeriesDetail = {
  title: string;
  slug?: string;
  series_code?: string | number | null;
  series_codes?: Array<string | number>;
  season_count?: number;
  episode_count?: number;
  count?: number;
  image?: string | null;
  vj?: string | null;
  description?: string | null;
  seasons?: MunowatchSeriesSeason[];
  episodes?: MunowatchSeriesEpisode[];
  seed_id?: string | number | null;
  base_name?: string | null;
  release_year?: number | string | null;
  year?: number | string | null;
  release_date?: string | null;
  releaseDate?: string | null;
  first_air_date?: string | null;
};

export type MunowatchSearchResponse = {
  query?: string;
  type_filter?: string;
  total?: number;
  movies?: MunowatchDashboardItem[];
  series?: MunowatchSeriesDetail[];
  items?: MunowatchDashboardItem[];
};

export type MunowatchChannel = {
  id: string;
  name: string;
  category?: string;
  bitrate?: string;
  resolution?: string;
  currentShow?: string;
  vj?: string;
  viewers?: string;
  thumbnail?: string;
  playingurl?: string;
};

export type JsonSerializable =
  string | number | boolean | null | { [key: string]: JsonSerializable } | JsonSerializable[];

export type MunowatchDiagnostics = {
  baseUrl: string;
  apiKeyConfigured: boolean;
  authError: boolean;
  quotaExceeded?: boolean;
  quotaRemaining?: number | null;
  reachable: boolean;
  dashboardReachable: boolean;
  offlineReason: string | null;
  presets: JsonSerializable;
  audit: JsonSerializable;
  workerCode: JsonSerializable;
  workerStatus?: JsonSerializable;
  checkedAt: string;
  recentErrors: Array<{ timestamp: string; endpoint: string; status: number; message: string }>;
};

export type MunowatchPlayRef =
  | { kind: "movie"; id: string }
  | { kind: "episode"; id: string }
  | { kind: "channel"; id: string }
  | { kind: "series"; code: string };

export class MunowatchApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly endpoint: string,
    public readonly isHtmlHostError = false,
  ) {
    super(message);
    this.name = "MunowatchApiError";
  }
}

const recentErrors: Array<{
  timestamp: string;
  endpoint: string;
  status: number;
  message: string;
}> = [];

let lastObservedQuotaRemaining: number | null = null;

export function getMunowatchQuotaRemaining(): number | null {
  return lastObservedQuotaRemaining;
}

function captureQuotaFromHeaders(headers: Headers): void {
  const raw =
    headers.get("x-requests-remaining") ??
    headers.get("requests-remaining") ??
    headers.get("x-ratelimit-remaining");
  if (raw === null) return;
  const parsed = Number(raw.trim());
  if (Number.isFinite(parsed) && parsed >= 0) {
    lastObservedQuotaRemaining = Math.floor(parsed);
  }
}

const DEAD_MOVIE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours for upstream dead/deleted movie IDs
const TRANSIENT_MOVIE_TTL_MS = 10 * 60 * 1000; // 10 min cooldown for transient failures
const MAX_UNAVAILABLE_MOVIE_ENTRIES = 2_000;
const PRIMARY_OUTAGE_COOLDOWN_MS = 5 * 60_000; // 5m automatic SoftWatch backup failover window while primary is 502/503/504

const DEFAULT_SOFTWATCH_BACKUP_PRIMARY_MODE = true;
let primaryOutageUntilMs = 0;
let softwatchBackupOverrideForTests: boolean | null = null;
let softwatchBackupPrimaryOverrideForTests: boolean | null = null;

function isSoftwatchBackupEnabled(): boolean {
  if (softwatchBackupOverrideForTests !== null) return softwatchBackupOverrideForTests;
  if (typeof process !== "undefined" && process.env?.["VITEST"]) return false;
  return true;
}

/**
 * When true, all catalog, search, metadata, and playback requests stay strictly on the
 * SoftWatch backup (plus local snapshot) without contacting the offline primary MunoWatch host.
 * Set `MUNOWATCH_USE_BACKUP_ONLY=false` once primary MunoWatch is back online.
 */
export function isSoftwatchBackupPrimaryMode(): boolean {
  if (!isSoftwatchBackupEnabled()) return false;
  if (softwatchBackupPrimaryOverrideForTests !== null) {
    return softwatchBackupPrimaryOverrideForTests;
  }
  const raw =
    typeof process !== "undefined"
      ? process.env?.["MUNOWATCH_USE_BACKUP_ONLY"]?.trim().toLowerCase()
      : undefined;
  if (raw === "false" || raw === "0" || raw === "no" || raw === "off") return false;
  if (raw === "true" || raw === "1" || raw === "yes" || raw === "on") return true;
  if (typeof process !== "undefined" && process.env?.["VITEST"]) return false;
  return DEFAULT_SOFTWATCH_BACKUP_PRIMARY_MODE;
}

function isPrimaryOutageStatus(status: number | undefined | null): boolean {
  return status === 0 || status === 408 || status === 502 || status === 503 || status === 504;
}

function isPrimaryOutageError(err: unknown): boolean {
  if (!(err instanceof MunowatchApiError)) return false;
  return isPrimaryOutageStatus(err.status) || err.isHtmlHostError;
}

function isPrimaryInOutageCooldown(): boolean {
  return isSoftwatchBackupEnabled() && Date.now() < primaryOutageUntilMs;
}

function markPrimaryOutageCooldown(status?: number | null): void {
  if (!isSoftwatchBackupEnabled() || !isPrimaryOutageStatus(status)) return;
  primaryOutageUntilMs = Date.now() + PRIMARY_OUTAGE_COOLDOWN_MS;
}

function clearPrimaryOutageCooldown(): void {
  primaryOutageUntilMs = 0;
}

/** Test-only helper to toggle SoftWatch backup failover and reset primary outage cooldown. */
export function setSoftwatchBackupEnabledForTests(enabled: boolean | null): void {
  softwatchBackupOverrideForTests = enabled;
  primaryOutageUntilMs = 0;
}

/** Test-only helper to toggle strict SoftWatch backup-primary mode. */
export function setSoftwatchBackupPrimaryModeForTests(enabled: boolean | null): void {
  softwatchBackupPrimaryOverrideForTests = enabled;
  primaryOutageUntilMs = 0;
}

export function isSoftwatchBackupAvailable(): boolean {
  return isSoftwatchBackupEnabled();
}

function isPrimaryHtmlErrorResponse(
  status: number,
  bodyText?: string | null,
  contentType?: string | null,
): boolean {
  if (status !== 404 && status !== 410 && status < 500) return false;
  return isHtmlPayload(bodyText ?? "", contentType);
}

const unavailableMovieIds = new Map<
  string,
  { expiresAt: number; status: number; reason: string }
>();

export function isMunowatchDeadItemResponse(
  status: number,
  bodyText?: string | null,
  contentType?: string | null,
): boolean {
  // Never treat an HTML host/proxy error page (e.g. Cloud Run "404 Page not found") as a deleted title
  if (isHtmlPayload(bodyText ?? "", contentType)) return false;
  if (status === 404 || status === 410) return true;
  if (status === 500 && bodyText && /download failed:\s*(?:404|410|500)/i.test(bodyText)) {
    return true;
  }
  return false;
}

export function markMunowatchMovieUnavailable(
  munowatchId: string,
  status: number,
  reason = "Upstream media unavailable",
  ttlMs = status === 404 || status === 410 || status === 500
    ? DEAD_MOVIE_TTL_MS
    : TRANSIENT_MOVIE_TTL_MS,
) {
  const cleanId = munowatchId.trim();
  if (!cleanId) return;
  if (unavailableMovieIds.size >= MAX_UNAVAILABLE_MOVIE_ENTRIES && !unavailableMovieIds.has(cleanId)) {
    const oldestKey = unavailableMovieIds.keys().next().value;
    if (oldestKey) unavailableMovieIds.delete(oldestKey);
  }
  unavailableMovieIds.set(cleanId, {
    expiresAt: Date.now() + Math.max(1_000, ttlMs),
    status,
    reason,
  });
}

export function isMunowatchMovieUnavailable(munowatchId: string): boolean {
  const cleanId = munowatchId.trim();
  if (!cleanId) return false;
  const entry = unavailableMovieIds.get(cleanId);
  if (!entry) return false;
  if (Date.now() >= entry.expiresAt) {
    unavailableMovieIds.delete(cleanId);
    return false;
  }
  return true;
}

export function clearMunowatchUnavailableCache() {
  unavailableMovieIds.clear();
}

let lastAuthOrQuotaError: { status: number; message: string; atMs: number; key: string } | null = null;

export function clearMunowatchRecentErrors() {
  recentErrors.length = 0;
  lastAuthOrQuotaError = null;
  rejectedMunowatchKeys.clear();
}

function recordMunowatchError(endpoint: string, status: number, message: string) {
  const now = Date.now();
  const safeMessage = scrubMunowatchSecrets(message);
  if (status === 401 || status === 403 || status === 429) {
    lastAuthOrQuotaError = {
      status,
      message: safeMessage,
      atMs: now,
      key: munowatchApiKey() ?? "",
    };
  }
  const duplicate = recentErrors.find(
    (entry) =>
      entry.endpoint === endpoint &&
      entry.status === status &&
      now - Date.parse(entry.timestamp) < 60_000,
  );
  if (duplicate) {
    duplicate.timestamp = new Date(now).toISOString();
    duplicate.message = safeMessage;
    return;
  }
  recentErrors.unshift({
    timestamp: new Date(now).toISOString(),
    endpoint,
    status,
    message: safeMessage,
  });
  if (recentErrors.length > 40) recentErrors.length = 40;
}

export function getRecentMunowatchAuthOrQuotaError(): {
  status: number;
  message: string;
} | null {
  if (!lastAuthOrQuotaError) return null;
  if (lastAuthOrQuotaError.key !== (munowatchApiKey() ?? "")) {
    lastAuthOrQuotaError = null;
    return null;
  }
  if (Date.now() - lastAuthOrQuotaError.atMs > 30_000) {
    return null;
  }
  return { status: lastAuthOrQuotaError.status, message: lastAuthOrQuotaError.message };
}

export function getMunowatchRecentErrors() {
  return [...recentErrors];
}

function isDisallowedHostname(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (/^10\./.test(host)) return true;
  if (/^127\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true;
  if (/^(fe80|fc00|fd00):/i.test(host)) return true;
  return false;
}

function hasRedactedUrlPlaceholder(parsed: URL): boolean {
  // Reject masked/redacted placeholder URLs returned by catalog endpoints
  // (e.g. "https://munotek-vault.b-cdn.net/......", "/stream/67906?api_key=......", or "/...").
  // Allow real media filenames that legitimately contain an ellipsis ("..."), such as
  // "TWELVE LEGENDS 1...vj baros.mp4" or "EP.13. Emperors Secret Army vj banks...END.mp4".
  if (/\.{4,}/.test(parsed.pathname) || /\.{3,}/.test(parsed.search)) {
    return true;
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "..." || /^\.{3,}$/.test(seg))) {
    return true;
  }
  if (parsed.pathname.includes("...")) {
    const looksLikeMediaFile = /\.(?:mp4|m3u8|mkv|webm|mov|m4v|ts)$/i.test(parsed.pathname);
    if (!looksLikeMediaFile) return true;
  }
  return false;
}

export function isSafeMunowatchMediaUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (isDisallowedHostname(parsed.hostname)) return false;
    if (hasRedactedUrlPlaceholder(parsed)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true when a direct media URL is hosted on a legacy non-BunnyCDN server that either
 * rejects browser Referer headers with HTTP 403 or omits CORS headers (`Access-Control-Allow-Origin`),
 * making direct browser `<video>` playback unreliable across mobile browsers, WebViews, and PiP.
 * Those hosts should stream through our signed Referer-stripped `/api/munowatch/play` proxy first.
 */
export function shouldProxyMunowatchMediaUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return true;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    // BunnyCDN pull zones (`.b-cdn.net`) support CORS `*`, fast HTTP Range, and work directly
    // when `<meta name="referrer" content="no-referrer">` is active (with proxy kept as fallback).
    if (host.endsWith(".b-cdn.net")) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

let runtimeBaseUrlOverride: string | null = null;

/**
 * Validates and normalizes a Munowatch API base URL:
 * - Enforces HTTPS only
 * - Rejects credentials and localhost / RFC1918 / link-local / internal hostnames (SSRF guard)
 * - Preserves non-root path prefixes (e.g. `https://proxy.example.com/munowatch`) without trailing slash
 */
export function normalizeMunowatchBaseUrl(raw?: string | null): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return null;
    }
    if (isDisallowedHostname(parsed.hostname)) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return cleanPath && cleanPath !== "/" ? `${parsed.origin}${cleanPath}` : parsed.origin;
  } catch {
    return null;
  }
}

export function setMunowatchBaseUrlOverride(rawUrl: string | null): string | null {
  if (rawUrl == null || !rawUrl.trim()) {
    runtimeBaseUrlOverride = null;
    return null;
  }
  const normalized = normalizeMunowatchBaseUrl(rawUrl);
  if (!normalized) {
    throw new Error(
      "Invalid Munowatch base URL: must be a public HTTPS URL (localhost and private IPs are blocked).",
    );
  }
  runtimeBaseUrlOverride = normalized;
  return normalized;
}

export function getMunowatchBaseUrlOverride(): string | null {
  return runtimeBaseUrlOverride;
}

export function munowatchBaseUrl(): string {
  if (runtimeBaseUrlOverride) return runtimeBaseUrlOverride;
  const envUrl = normalizeMunowatchBaseUrl(getServerEnv("MUNOWATCH_API_BASE_URL"));
  if (envUrl) return envUrl;
  const localEnvUrl = normalizeMunowatchBaseUrl(readLocalEnvValue("MUNOWATCH_API_BASE_URL"));
  return localEnvUrl ?? DEFAULT_MUNOWATCH_BASE_URL;
}

/**
 * Normalizes a server-side `MUNOWATCH_API_KEY` secret value, safely extracting the raw key
 * if an admin accidentally pasted `?api_key=...`, `api_key=...`, `MUNOWATCH_API_KEY=...`,
 * `Bearer ...`, or a full URL containing `?api_key=...` or `/<KEY>/dashboard`.
 */
export function normalizeMunowatchApiKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let val = raw.trim();
  if (!val) return null;
  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    val = val.slice(1, -1).trim();
  }
  if (!val) return null;

  if (/^https?:\/\//i.test(val)) {
    try {
      const parsed = new URL(val);
      const fromQuery =
        parsed.searchParams.get("api_key") ||
        parsed.searchParams.get("apikey") ||
        parsed.searchParams.get("key");
      if (fromQuery?.trim()) return fromQuery.trim();
      const fromDevPath = /^\/(jn_dev_[a-z0-9_-]+)(?:\/|$)/i.exec(parsed.pathname);
      if (fromDevPath?.[1]) return fromDevPath[1].trim();
      const fromGenericPath =
        /^\/+([a-z0-9_-]{8,128})\/+(?:dashboard|search|movie|serie|series)(?:\/|$)/i.exec(
          parsed.pathname,
        );
      if (fromGenericPath?.[1]) return fromGenericPath[1].trim();
    } catch {
      // fall through
    }
  }

  const headerMatch = /^x-api-key\s*:\s*(.+)$/i.exec(val);
  if (headerMatch?.[1]) {
    val = headerMatch[1].trim();
  } else {
    const pathPrefixMatch =
      /^\/(jn_dev_[a-z0-9_-]+)(?:\/|$)/i.exec(val) ??
      /^\/+([a-z0-9_-]{8,128})\/+(?:dashboard|search|movie|serie|series)(?:\/|$)/i.exec(val);
    if (pathPrefixMatch?.[1]) {
      val = pathPrefixMatch[1].trim();
    } else {
      const kvMatch = /^(?:[?&]?(?:api_key|apikey|key)|MUNOWATCH_API_KEY)\s*=\s*(.+)$/i.exec(val);
      if (kvMatch?.[1]) {
        val = kvMatch[1].split("&")[0]?.trim() ?? "";
      } else if (/^bearer\s+/i.test(val)) {
        val = val.replace(/^bearer\s+/i, "").trim();
      } else {
        const embeddedDevKey = /\b(jn_dev_[a-z0-9_-]{16,})\b/i.exec(val);
        if (embeddedDevKey?.[1]) {
          val = embeddedDevKey[1].trim();
        }
      }
    }
  }

  return val.length > 0 ? val : null;
}

const MUNOWATCH_KEY_ENV_NAMES = [
  "MUNOWATCH_API_KEY",
  "MUNO_WATCH_API_KEY",
  "MUMOWATCH_API_KEY",
  "MUMO_WATCH_API_KEY",
  "MUNO_API_KEY",
  "MUNOWATCH_KEY",
  "MUNOWATCH_API",
  "MUNO_KEY",
] as const;

type MunowatchKeyCandidate = {
  source: string;
  key: string;
};

const REJECTED_KEY_COOLDOWN_MS = 5 * 60 * 1000;
const rejectedMunowatchKeys = new Map<string, number>();

function isKeyRecentlyRejected(key: string): boolean {
  const rejectedAt = rejectedMunowatchKeys.get(key);
  if (rejectedAt === undefined) return false;
  if (Date.now() - rejectedAt > REJECTED_KEY_COOLDOWN_MS) {
    rejectedMunowatchKeys.delete(key);
    return false;
  }
  return true;
}

function markMunowatchKeyRejected(key: string | null): void {
  if (!key) return;
  rejectedMunowatchKeys.set(key, Date.now());
}

function collectMunowatchKeyCandidates(): MunowatchKeyCandidate[] {
  const candidates: MunowatchKeyCandidate[] = [];
  const seenKeys = new Set<string>();
  const addCandidate = (source: string, raw: string | null | undefined) => {
    const cleaned = normalizeMunowatchApiKey(raw);
    if (!cleaned || seenKeys.has(cleaned)) return;
    seenKeys.add(cleaned);
    candidates.push({ source, key: cleaned });
  };

  // Platform / Vercel process.env always takes precedence over local dev .env.local
  for (const envName of MUNOWATCH_KEY_ENV_NAMES) {
    addCandidate(envName, getServerEnv(envName));
  }

  addCandidate(".env.local:MUNOWATCH_API_KEY", readLocalEnvValue("MUNOWATCH_API_KEY"));

  // Fallback: if an admin pasted `https://mumowatch.ai.studio?api_key=YOUR_KEY` into
  // MUNOWATCH_API_BASE_URL, extract the key server-side while normalizeMunowatchBaseUrl strips it.
  const rawBaseUrl = getServerEnv("MUNOWATCH_API_BASE_URL")?.trim() ?? "";
  if (rawBaseUrl && /^https?:\/\//i.test(rawBaseUrl)) {
    try {
      const parsed = new URL(rawBaseUrl);
      const embedded =
        parsed.searchParams.get("api_key") ||
        parsed.searchParams.get("apikey") ||
        parsed.searchParams.get("key");
      addCandidate("MUNOWATCH_API_BASE_URL", embedded);
    } catch {
      // Ignore malformed env URL
    }
  }

  // Also check any other server-only env var whose name mentions MUNO/MUMO (strictly excluding
  // signing/ticket secrets so MUNOWATCH_TICKET_SECRET is NEVER sent as an outbound API key).
  if (typeof process !== "undefined" && process.env && !process.env["VITEST"]) {
    for (const [envName, rawVal] of Object.entries(process.env)) {
      if (!rawVal || envName.startsWith("VITE_") || envName === "MUNOWATCH_API_BASE_URL") continue;
      if (
        /(?:muno|mumo)/i.test(envName) &&
        !/interval|url|base|secret|ticket|signing|jwt|webhook|token/i.test(envName)
      ) {
        addCandidate(envName, rawVal);
      } else if (/\bjn_dev_[a-z0-9_-]{16,}\b/i.test(rawVal)) {
        addCandidate(envName, rawVal);
      }
    }
  }

  return candidates;
}

function getActiveMunowatchKeyCandidate(): MunowatchKeyCandidate | null {
  const candidates = collectMunowatchKeyCandidates();
  if (candidates.length === 0) return null;
  const nonRejected = candidates.find((c) => !isKeyRecentlyRejected(c.key));
  return nonRejected ?? candidates[0]!;
}

/** Returns the server env variable name currently supplying the Munowatch key (never the key value). */
export function getMunowatchApiKeySourceName(): string | null {
  return getActiveMunowatchKeyCandidate()?.source ?? null;
}

/** Server-only Munowatch API key read from `MUNOWATCH_API_KEY` (or alternate server env vars / `?api_key=` in `MUNOWATCH_API_BASE_URL`). Never exposed to browser bundles or logs. */
export function munowatchApiKey(): string | null {
  return getActiveMunowatchKeyCandidate()?.key ?? null;
}

export function isMunowatchApiKeyConfigured(): boolean {
  return munowatchApiKey() !== null;
}

/**
 * Redacts any `api_key` query parameter values or the configured `MUNOWATCH_API_KEY`
 * so credentials can never leak into error messages, sync logs, or admin diagnostics.
 */
export function scrubMunowatchSecrets(text: string): string {
  if (!text) return "";
  let out = text.replace(/([?&]api_key=)[^&\s"'<>]+/gi, "$1[REDACTED]");
  const key = munowatchApiKey();
  if (key && key.length >= 4) {
    out = out.split(key).join("[REDACTED]");
    const encodedKey = encodeURIComponent(key);
    if (encodedKey !== key) {
      out = out.split(encodedKey).join("[REDACTED]");
    }
  }
  return out;
}

/** Returns true when `rawUrl` targets the Munowatch API origin (which requires `?api_key=`). */
export function isMunowatchApiOriginUrl(
  rawUrl: string | null | undefined,
  baseUrl = munowatchBaseUrl(),
): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const baseOrigin = new URL(baseUrl).origin;
    const defaultOrigin = new URL(DEFAULT_MUNOWATCH_BASE_URL).origin;
    return parsed.origin === baseOrigin || parsed.origin === defaultOrigin;
  } catch {
    return false;
  }
}

/**
 * Server-only: attaches the path-based `/<API_KEY>/...` prefix ONLY when `rawUrl` targets
 * the Munowatch API origin. Never attaches the API key to external CDN hosts.
 */
export function attachMunowatchApiKeyIfNeeded(
  rawUrl: string,
  baseUrl = munowatchBaseUrl(),
): string {
  if (!isMunowatchApiOriginUrl(rawUrl, baseUrl)) return rawUrl;
  const apiKey = munowatchApiKey();
  if (!apiKey) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    const encoded = encodeURIComponent(apiKey);
    const prefix = `/${encoded}`;
    if (parsed.searchParams.has("api_key")) {
      parsed.searchParams.delete("api_key");
    }
    if (parsed.pathname !== prefix && !parsed.pathname.startsWith(`${prefix}/`)) {
      const cleanPath = parsed.pathname.startsWith("/") ? parsed.pathname : `/${parsed.pathname}`;
      parsed.pathname = `${prefix}${cleanPath}`;
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * Server-only media fetcher for Munowatch URLs:
 * - Omits Referer/Origin (required by munotek-vault.b-cdn.net)
 * - Attaches `?api_key=...` strictly on Munowatch API-origin hops and follows off-origin
 *   redirects manually so the API key never leaks to third-party CDNs.
 */
const MUNOWATCH_MEDIA_HEADER_TIMEOUT_MS = 15_000;

async function fetchWithHeaderTimeout(
  url: string,
  init: Omit<RequestInit, "signal">,
  callerSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    const err = new Error("Upstream media response headers timed out");
    err.name = "TimeoutError";
    controller.abort(err);
  }, MUNOWATCH_MEDIA_HEADER_TIMEOUT_MS);

  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    // Clear TTFB timer as soon as response headers arrive so streaming video chunks are NEVER aborted mid-stream
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    if (controller.signal.aborted && controller.signal.reason instanceof Error) {
      throw controller.signal.reason;
    }
    throw err;
  } finally {
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}

export async function fetchMunowatchMediaSafe(
  mediaUrl: string,
  extraHeaders: Record<string, string>,
  signal: AbortSignal,
  reqMethod: "GET" | "HEAD" = "GET",
): Promise<Response> {
  if (MUNOWATCH_API_DISCONNECTED) {
    return new Response(
      JSON.stringify({ ok: false, error: "Munowatch movie API is disconnected." }),
      { status: 410, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  }
  const baseUrl = munowatchBaseUrl();
  const runHop = async (targetUrl: string, method: "GET" | "HEAD"): Promise<Response> => {
    const onApiOrigin = isMunowatchApiOriginUrl(targetUrl, baseUrl);
    const hopUrl = onApiOrigin ? attachMunowatchApiKeyIfNeeded(targetUrl, baseUrl) : targetUrl;
    const apiKey = onApiOrigin ? munowatchApiKey() : null;
    const hopHeaders = apiKey ? { ...extraHeaders, "X-Api-Key": apiKey } : extraHeaders;
    const res = await fetchWithHeaderTimeout(
      hopUrl,
      {
        method,
        headers: hopHeaders,
        redirect: onApiOrigin ? "manual" : "follow",
      },
      signal,
    );
    if (onApiOrigin) captureQuotaFromHeaders(res.headers);

    if (onApiOrigin && res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (loc) {
        const nextUrl = stripMunowatchApiKeyFromRedirect(
          new URL(loc, `${baseUrl}/`).toString(),
          baseUrl,
        );
        if (isSafeMunowatchMediaUrl(nextUrl)) {
          const nextOnApiOrigin = isMunowatchApiOriginUrl(nextUrl, baseUrl);
          const secondUrl = nextOnApiOrigin
            ? attachMunowatchApiKeyIfNeeded(nextUrl, baseUrl)
            : nextUrl;
          const secondHeaders =
            nextOnApiOrigin && apiKey ? { ...extraHeaders, "X-Api-Key": apiKey } : extraHeaders;
          return fetchWithHeaderTimeout(
            secondUrl,
            {
              method,
              headers: secondHeaders,
              redirect: "follow",
            },
            signal,
          );
        }
      }
    }
    return res;
  };

  const res = await runHop(mediaUrl, reqMethod);
  if (reqMethod === "HEAD" && (res.status === 405 || res.status === 501)) {
    await res.body?.cancel().catch(() => {});
    const rangeHeaders = { ...extraHeaders, Range: extraHeaders["Range"] || "bytes=0-0" };
    return fetchMunowatchMediaSafe(mediaUrl, rangeHeaders, signal, "GET");
  }
  return res;
}

/**
 * Builds an outbound Munowatch upstream request URL using path-based key authentication:
 *   `https://mumowatch.ai.studio/<API_KEY>/<endpoint>`
 * Preserves existing query parameters cleanly without exposing the key to browser bundles.
 */
export function buildMunowatchRequestUrl(endpoint: string, baseUrl = munowatchBaseUrl()): string {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const normalizedEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  const apiKey = munowatchApiKey();
  const keyPrefix = apiKey ? `/${encodeURIComponent(apiKey)}` : "";
  const url = new URL(`${normalizedBase}${keyPrefix}${normalizedEndpoint}`);
  return url.toString();
}

/** Ensures a redirect Location target never carries the server's Munowatch `api_key` back to clients. */
function stripMunowatchApiKeyFromRedirect(candidateUrl: string, baseUrl: string): string {
  try {
    const parsed = new URL(candidateUrl);
    const baseOrigin = new URL(baseUrl).origin;
    if (parsed.origin === baseOrigin) {
      if (parsed.searchParams.has("api_key")) {
        parsed.searchParams.delete("api_key");
      }
      const apiKey = munowatchApiKey();
      if (apiKey) {
        const encoded = encodeURIComponent(apiKey);
        const strippedPath = parsed.pathname
          .replace(new RegExp(`^/+${encoded.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=/|$)`), "")
          .replace(/^\/+/, "/");
        parsed.pathname = strippedPath || "/";
      }
      return parsed.toString();
    }
    return parsed.toString();
  } catch {
    return candidateUrl;
  }
}

export function isHtmlPayload(snippet: string, contentType?: string | null): boolean {
  if ((contentType ?? "").toLowerCase().includes("text/html")) return true;
  return /^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(snippet);
}

export function formatMunowatchErrorMessage(
  status: number,
  endpoint: string,
  snippet: string,
  contentType: string,
  baseUrl: string,
): string {
  const cleanEndpoint = scrubMunowatchSecrets(endpoint);
  const trimmed = scrubMunowatchSecrets(snippet.trim());
  if (status === 401) {
    const sourceName = getMunowatchApiKeySourceName();
    return sourceName
      ? `Munowatch API (${baseUrl}) rejected the key from ${sourceName} (HTTP 401) on ${cleanEndpoint}. Verify your key in server environment secrets.`
      : `Munowatch API (${baseUrl}) requires an API key (HTTP 401) on ${cleanEndpoint}. Configure MUNOWATCH_API_KEY in server environment secrets to enable syncing.`;
  }
  if (status === 429) {
    return `Munowatch API request quota exhausted (HTTP 429) on ${cleanEndpoint}. Refill or upgrade your developer quota at ${baseUrl}.`;
  }
  if (isHtmlPayload(trimmed, contentType)) {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(trimmed);
    const title = (titleMatch?.[1] ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    const titlePart = title ? ` (${title})` : "";

    if (status === 404) {
      return `Munowatch upstream (${baseUrl}) returned HTTP 404${titlePart} on ${cleanEndpoint}. The proxy service appears offline or moved — update MUNOWATCH_API_BASE_URL or set a new Upstream URL in Admin → Munowatch Auto-Sync.`;
    }
    if (status === 502 || status === 503 || status === 504) {
      return `Munowatch API (${baseUrl}) is temporarily unavailable (HTTP ${status}) on ${cleanEndpoint}. Please retry shortly.`;
    }
    if (status >= 200 && status < 300) {
      return `Munowatch upstream (${baseUrl}) returned HTML${titlePart} instead of JSON on ${cleanEndpoint}. Verify that MUNOWATCH_API_BASE_URL points to a working Munowatch API proxy.`;
    }
    return `Munowatch upstream (${baseUrl}) returned HTTP ${status}${titlePart} HTML on ${cleanEndpoint}.`;
  }

  let detail = "";
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const candidate = parsed["error"] ?? parsed["message"] ?? parsed["detail"];
      if (typeof candidate === "string" && candidate.trim()) {
        detail = candidate.trim();
      }
    } catch {
      // Plain text error body
    }
    if (!detail) {
      detail = trimmed
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    }
  }

  const bounded = scrubMunowatchSecrets(detail).slice(0, 160);
  return bounded
    ? `Munowatch API error (${status}) on ${cleanEndpoint}: ${bounded}`
    : `Munowatch API error (${status}) on ${cleanEndpoint}`;
}

export function getMunowatchSyncIntervalMinutes(): number {
  const raw = Number(getServerEnv("MUNOWATCH_SYNC_INTERVAL_MINUTES") ?? "15");
  if (!Number.isFinite(raw) || raw < 5) return 15;
  return Math.min(1440, Math.round(raw));
}

export function normalizeVjName(raw?: string | null): string {
  if (!raw) return "";
  let cleaned = raw.trim().replace(/\s+/g, " ");
  // Strip repeated leading "VJ " / "V.J." prefixes (because UI templates already display "VJ {vj_name}")
  while (/^v\.?\s*j\.?(?=$|[\s:.-])[\s:.-]*/i.test(cleaned)) {
    cleaned = cleaned.replace(/^v\.?\s*j\.?(?=$|[\s:.-])[\s:.-]*/i, "").trim();
  }
  if (!cleaned) return "";
  const lower = cleaned.toLowerCase();
  if (lower === "hd") return "HD";
  if (lower === "ice p") return "Ice P";
  if (lower === "little t") return "Little T";
  if (lower === "mr k") return "Mr K";
  return cleaned
    .split(" ")
    .filter(Boolean)
    .map((part) => {
      if (part.length <= 2 && /^[a-z]+$/i.test(part) && part.toLowerCase() === "hd") return "HD";
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    })
    .join(" ");
}

/**
 * Detects synthetic stub titles emitted by Munowatch `/dashboard` for unexpanded items
 * (e.g., `"Media #1990"`, `"Media #67581"`, `"Untitled"`).
 */
export function isMunowatchPlaceholderTitle(title?: string | null): boolean {
  const clean = title?.trim() ?? "";
  if (!clean) return true;
  if (/^media\s*#\d+$/i.test(clean)) return true;
  if (/^untitled(?:\s+(?:movie|series|media|title))?$/i.test(clean)) return true;
  return false;
}

/**
 * Detects synthetic stub descriptions emitted by Munowatch `/dashboard` for unexpanded items.
 */
export function isMunowatchPlaceholderDescription(description?: string | null): boolean {
  const clean = description?.trim() ?? "";
  if (!clean) return true;
  return /available for instant high-speed streaming via munowatch proxy/i.test(clean);
}

/**
 * Detects the generic `"VJ Luganda"` / `"Luganda"` stub VJ emitted on unexpanded dashboard rows.
 */
export function isMunowatchPlaceholderVj(vj?: string | null): boolean {
  const clean = normalizeVjName(vj);
  if (!clean) return true;
  return clean.toLowerCase() === "luganda";
}

/**
 * Extracts a numeric Munowatch ID from `munowatch_id`, a stub title (`"Media #1990"`),
 * or a Munowatch slug (`"media-1990-mw-1990"`).
 */
export function extractMunowatchIdFromPlaceholder(row: {
  munowatch_id?: string | null;
  title?: string | null;
  slug?: string | null;
}): string | null {
  const explicit = row.munowatch_id?.trim();
  if (explicit) return explicit;
  const titleMatch = /^media\s*#(\d+)$/i.exec(row.title?.trim() ?? "");
  if (titleMatch?.[1]) return titleMatch[1];
  const slugMatch = /-mw-(\d+)$/i.exec(row.slug?.trim() ?? "");
  if (slugMatch?.[1]) return slugMatch[1];
  return null;
}

/**
 * Returns a verified safe HTTPS playback URL from a Munowatch movie detail or fallback field,
 * or `null` if no direct playable URL is present.
 */
export function extractDirectMunowatchPlayUrl(
  detail?: Pick<MunowatchMovieDetail, "playingurl" | "streamurl"> | null,
  fallbackPlayingUrl?: string | null,
): string | null {
  const candidates = [detail?.playingurl, detail?.streamurl, fallbackPlayingUrl];
  for (const raw of candidates) {
    const trimmed = raw?.trim() ?? "";
    if (trimmed && isSafeMunowatchMediaUrl(trimmed)) return trimmed;
  }
  return null;
}

/**
 * Upstream Munowatch renders `XXh YYm` where series episodes often encode MM:SS as hours/minutes
 * (e.g., `"47h 10m"` = 47m 10s, `"53h 20m"` = 53m 20s), while movies encode `"01h 24m"` = 84m.
 */
export function parseMunowatchDurationMinutes(raw?: string | number | null): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw >= 600 ? Math.max(1, Math.round(raw / 60)) : Math.round(raw);
  }
  if (!raw || typeof raw !== "string") return 0;
  const s = raw.trim();
  if (!s) return 0;

  const hm = /^(\d+)\s*h(?:\s*(\d+)\s*m)?/i.exec(s);
  if (hm) {
    const hours = Number(hm[1] ?? 0);
    const mins = Number(hm[2] ?? 0);
    if (hours >= 10) {
      return Math.max(1, hours + (mins >= 30 ? 1 : 0));
    }
    return Math.max(1, hours * 60 + mins);
  }

  const mmss = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(s);
  if (mmss) {
    if (mmss[3] !== undefined) {
      const h = Number(mmss[1]);
      const m = Number(mmss[2]);
      return h >= 10 ? Math.max(1, h) : Math.max(1, h * 60 + m);
    }
    return Math.max(1, Number(mmss[1]));
  }

  const minsOnly = /^(\d+)\s*(?:m|min|mins|minutes?)\b/i.exec(s);
  if (minsOnly) {
    return Math.max(1, Number(minsOnly[1]));
  }

  const plain = Number(s);
  if (Number.isFinite(plain) && plain > 0) {
    return plain >= 600 ? Math.max(1, Math.round(plain / 60)) : Math.round(plain);
  }
  return 0;
}

export function parseMunowatchSizeBytes(raw?: string | null): number | null {
  if (!raw || typeof raw !== "string") return null;
  const m = /([\d.]+)\s*(B|KB|MB|GB|TB)\b/i.exec(raw.trim());
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = (m[2] ?? "MB").toUpperCase();
  const multipliers: Record<string, number> = {
    B: 1,
    KB: 1024,
    MB: 1024 ** 2,
    GB: 1024 ** 3,
    TB: 1024 ** 4,
  };
  return Math.round(value * (multipliers[unit] ?? 1024 ** 2));
}

export function parseMunowatchQualities(raw?: string | null): string[] {
  if (!raw) return ["720p", "1080p"];
  const upper = raw.toUpperCase();
  if (upper.includes("4K") || upper.includes("2160")) return ["720p", "1080p", "4K"];
  if (upper.includes("1080") || upper.includes("FHD")) return ["720p", "1080p"];
  if (upper.includes("480") || upper.includes("SD")) return ["480p", "720p"];
  return ["720p", "1080p"];
}

export type MunowatchYearFields = {
  release_year?: number | string | null;
  year?: number | string | null;
  release_date?: string | null;
  releaseDate?: string | null;
  released?: string | null;
  aired?: string | null;
  first_air_date?: string | null;
};

export function isValidMunowatchReleaseYear(
  year: number,
  maxYear = new Date().getUTCFullYear() + 1,
): boolean {
  return Number.isInteger(year) && year >= 1900 && year <= maxYear;
}

/**
 * Parses an explicit year or date field (e.g. `2022`, `"2022"`, `"2022-11-18"`, `"May 16, 2024"`)
 * into a validated 4-digit release year, rejecting invalid or non-year values like `1080` or `0`.
 */
export function parseMunowatchYearValue(
  raw: unknown,
  maxYear = new Date().getUTCFullYear() + 1,
): number | null {
  if (typeof raw === "number") {
    return isValidMunowatchReleaseYear(raw, maxYear) ? raw : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const exact = /^(19\d{2}|20\d{2})$/.exec(trimmed);
  if (exact?.[1]) {
    const y = Number(exact[1]);
    return isValidMunowatchReleaseYear(y, maxYear) ? y : null;
  }

  const isoPrefix = /^(19\d{2}|20\d{2})[-/.]\d{1,2}(?:[-/.]\d{1,2})?/.exec(trimmed);
  if (isoPrefix?.[1]) {
    const y = Number(isoPrefix[1]);
    return isValidMunowatchReleaseYear(y, maxYear) ? y : null;
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    const y = new Date(parsedMs).getUTCFullYear();
    if (isValidMunowatchReleaseYear(y, maxYear)) return y;
  }

  return null;
}

/**
 * Extracts an explicit upstream release year from Munowatch payload year/date fields.
 * Never uses `timestamp`, which upstream sets to the current server response time.
 */
export function extractMunowatchExplicitReleaseYear(
  ...sources: Array<MunowatchYearFields | null | undefined>
): number | null {
  for (const src of sources) {
    if (!src) continue;
    const candidates = [
      src.release_year,
      src.year,
      src.release_date,
      src.releaseDate,
      src.released,
      src.aired,
      src.first_air_date,
    ];
    for (const candidate of candidates) {
      const parsed = parseMunowatchYearValue(candidate);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

/**
 * Extracts a release year tag explicitly attached to a title (e.g. `"Boonie Bears (2022)"`,
 * `"Avatar [2009]"`), without misreading titles that contain years as part of their name
 * (like `"2012"`, `"1917"`, or `"Blade Runner 2049"`).
 */
export function extractReleaseYearFromTitle(
  title?: string | null,
  maxYear = new Date().getUTCFullYear() + 1,
): number | null {
  if (!title) return null;
  const trimmed = title.trim();
  if (!trimmed) return null;

  const bracketed = /[([](19\d{2}|20\d{2})[)\]]/g;
  let lastValid: number | null = null;
  for (const match of trimmed.matchAll(bracketed)) {
    const y = Number(match[1]);
    if (isValidMunowatchReleaseYear(y, maxYear)) {
      lastValid = y;
    }
  }
  return lastValid;
}

/**
 * Extracts a release year embedded in the decoded filename (basename) of a Munowatch
 * video `playingurl` (e.g. `Avatar.The.Way.of.Water.2022.1080p.mp4` -> `2022`,
 * `Boonie Bears Back To Earth (2022) Kevo.mp4` -> `2022`).
 * Ignores URL folder paths, resolutions (`1080p`, `2160p`), and codecs (`x264`).
 */
export function extractReleaseYearFromPlayUrl(
  playingUrl?: string | null,
  maxYear = new Date().getUTCFullYear() + 1,
): number | null {
  if (!playingUrl) return null;
  const trimmed = playingUrl.trim();
  if (!trimmed) return null;

  let pathname = trimmed;
  try {
    pathname = new URL(trimmed).pathname;
  } catch {
    pathname = trimmed.split(/[?#]/)[0] ?? trimmed;
  }
  const rawBase = pathname.split("/").filter(Boolean).pop() ?? "";
  if (!rawBase) return null;

  let filename = rawBase;
  try {
    filename = decodeURIComponent(rawBase);
  } catch {
    filename = rawBase;
  }
  // Strip video file extension
  filename = filename.replace(/\.(?:mp4|mkv|webm|m3u8|mov|avi|ts)$/i, "").trim();
  if (!filename) return null;

  // 1. Prefer explicitly bracketed years in filename: "(2022)" or "[2023]"
  const bracketed = extractReleaseYearFromTitle(filename, maxYear);
  if (bracketed !== null) return bracketed;

  // 2. Match delimited 4-digit years (e.g. ".2022.", " 2025 ", "_2024_", "-2021")
  //    excluding resolutions like "1080p" / "2160p" and hex/ID tokens.
  const delimited = /(?:^|[\s._(-])(19\d{2}|20\d{2})(?=$|[\s._)\]-])/g;
  const matches: number[] = [];
  for (const m of filename.matchAll(delimited)) {
    const idx = m.index ?? 0;
    const afterIdx = idx + m[0].length;
    const nextChar = filename[afterIdx] ?? "";
    if (nextChar.toLowerCase() === "p" || nextChar.toLowerCase() === "i") continue;
    const y = Number(m[1]);
    if (isValidMunowatchReleaseYear(y, maxYear)) {
      matches.push(y);
    }
  }
  // If multiple years appear (e.g. "2012.2009.1080p"), the release year tag comes last
  return matches.length > 0 ? matches[matches.length - 1]! : null;
}

/**
 * Normalizes a movie or series title for reliable cross-matching against catalog rows
 * and external metadata lookups.
 */
export function normalizeTitleForYearMatch(raw?: string | null): string {
  if (!raw) return "";
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[([](?:19\d{2}|20\d{2})[)\]]/g, " ")
    .replace(/\b(?:v\.?\s*j\.?\s+[a-z0-9]+|1080p|720p|480p|4k|uhd|hdrip|webrip|bluray|x264|x265)\b/gi, " ")
    .replace(/\b(?:season|s)\s*0*\d+\b/gi, " ")
    .replace(/\b(?:episode|ep)\s*0*\d+\b/gi, " ")
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .toLowerCase();
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigrams.get(bg) ?? 0;
    if (count > 0) {
      bigrams.set(bg, count - 1);
      overlap++;
    }
  }
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function extractTrailingNumberToken(norm: string): string | null {
  const m = /(?:^|\s)(\d+)$/.exec(norm);
  return m?.[1] ?? null;
}

const RELEASE_YEAR_LOOKUP_CACHE_MAX = 6_000;
const releaseYearLookupCache = new Map<string, number | null>();

export function clearReleaseYearLookupCache(): void {
  releaseYearLookupCache.clear();
}

type ImdbSuggestionEntry = {
  id?: string;
  l?: string;
  q?: string;
  qid?: string;
  y?: number;
  rank?: number;
};

async function fetchImdbSuggestions(query: string): Promise<ImdbSuggestionEntry[]> {
  const clean = query.trim().toLowerCase();
  if (!clean) return [];
  const firstChar = clean.replace(/[^a-z0-9]/g, "")[0] || "x";
  const url = `https://v3.sg.media-imdb.com/suggestion/${encodeURIComponent(firstChar)}/${encodeURIComponent(clean)}.json`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "User-Agent": "Mozilla/5.0 (compatible; MovieStream/1.0)",
    },
    signal: AbortSignal.timeout(4_500),
  });
  if (!res.ok) return [];
  const json = (await res.json()) as { d?: ImdbSuggestionEntry[] };
  return Array.isArray(json.d) ? json.d : [];
}

/**
 * Resolves a movie or series's authoritative release year by title using IMDb's public
 * suggestion index, with strict title-similarity scoring (preventing sequel mismatches
 * like matching `"The Platform 2"` to `"The Platform"`). Results are cached in memory.
 */
export async function lookupReleaseYearByTitle(
  title: string,
  kind: "movie" | "series",
  opts: { hintedYear?: number | null; maxYear?: number } = {},
): Promise<number | null> {
  const maxYear = opts.maxYear ?? new Date().getUTCFullYear() + 1;
  const normalizedTarget = normalizeTitleForYearMatch(title);
  if (!normalizedTarget || normalizedTarget.length < 2) return null;

  const hintedYear =
    typeof opts.hintedYear === "number" && isValidMunowatchReleaseYear(opts.hintedYear, maxYear)
      ? opts.hintedYear
      : null;
  const cacheKey = `${kind}:${normalizedTarget}:${hintedYear ?? ""}`;
  if (releaseYearLookupCache.has(cacheKey)) {
    return releaseYearLookupCache.get(cacheKey) ?? null;
  }

  const writeCache = (val: number | null): number | null => {
    if (releaseYearLookupCache.size >= RELEASE_YEAR_LOOKUP_CACHE_MAX) {
      const oldest = releaseYearLookupCache.keys().next().value;
      if (oldest) releaseYearLookupCache.delete(oldest);
    }
    releaseYearLookupCache.set(cacheKey, val);
    return val;
  };

  try {
    const cleanQuery = title
      .replace(/[([](?:19\d{2}|20\d{2})[)\]]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    const suggestions = await fetchImdbSuggestions(cleanQuery);

    // If title ends in " 1" or " Part 1" (common on Munowatch for multi-part uploads / Episode 1)
    // and primary query had no exact hit, also query without the trailing "1" / "Part 1".
    const strippedPartOne = normalizedTarget.replace(/\s+(?:part\s+)?1$/i, "").trim();
    if (
      strippedPartOne &&
      strippedPartOne !== normalizedTarget &&
      !suggestions.some(
        (s) =>
          typeof s.y === "number" &&
          normalizeTitleForYearMatch(s.l) === normalizedTarget,
      )
    ) {
      const fallbackSuggestions = await fetchImdbSuggestions(strippedPartOne);
      if (fallbackSuggestions.length > 0) {
        const seenIds = new Set(suggestions.map((s) => s.id ?? `${s.l}:${s.y}`));
        for (const entry of fallbackSuggestions) {
          const key = entry.id ?? `${entry.l}:${entry.y}`;
          if (!seenIds.has(key)) {
            seenIds.add(key);
            suggestions.push(entry);
          }
        }
      }
    }

    const movieQids = new Set(["movie", "tvMovie", "video", "short"]);
    const seriesQids = new Set(["tvSeries", "tvMiniSeries"]);
    const targetSeqNum = extractTrailingNumberToken(normalizedTarget);

    type ScoredCandidate = {
      year: number;
      score: number;
      index: number;
    };
    const scored: ScoredCandidate[] = [];

    for (let idx = 0; idx < suggestions.length; idx++) {
      const entry = suggestions[idx];
      if (!entry?.l || typeof entry.y !== "number") continue;
      if (!isValidMunowatchReleaseYear(entry.y, maxYear)) continue;

      const qid = (entry.qid ?? "").trim();
      const isMovieType = movieQids.has(qid);
      const isSeriesType = seriesQids.has(qid);
      if (!isMovieType && !isSeriesType) continue;

      const normCand = normalizeTitleForYearMatch(entry.l);
      if (!normCand) continue;

      const candSeqNum = extractTrailingNumberToken(normCand);
      // Prevent sequel confusion: "The Platform 2" must NOT match "The Platform" (and vice versa),
      // except when target ends with "1" / "Part 1" matching the base title.
      if (targetSeqNum && targetSeqNum !== "1" && candSeqNum !== targetSeqNum) {
        continue;
      }
      if (!targetSeqNum && candSeqNum && candSeqNum !== "1") {
        continue;
      }

      let titleScore = 0;
      if (normCand === normalizedTarget) {
        titleScore = 100;
      } else if (strippedPartOne && strippedPartOne !== normalizedTarget && normCand === strippedPartOne) {
        titleScore = 92;
      } else {
        const sim = diceSimilarity(normalizedTarget, normCand);
        if (sim < 0.82) continue;
        // Require matching first word for fuzzy hits so unrelated short titles don't collide
        const targetFirst = normalizedTarget.split(" ")[0];
        const candFirst = normCand.split(" ")[0];
        if (targetFirst && candFirst && targetFirst !== candFirst && sim < 0.9) continue;
        titleScore = Math.round(sim * 90);
      }

      const kindMatches = kind === "series" ? isSeriesType : isMovieType;
      // Only accept cross-type matches (e.g. series imported as a single movie row) when title is an exact match
      if (!kindMatches && titleScore < 92) continue;

      let totalScore = titleScore + (kindMatches ? 12 : 0);
      // Boost if hintedYear (from filename) matches this exact candidate (within ±1 year)
      if (hintedYear !== null && Math.abs(entry.y - hintedYear) <= 1) {
        totalScore += 8;
      }
      // Small popularity tie-breaker favoring higher-ranked IMDb suggestions
      totalScore += Math.max(0, 4 - idx * 0.5);

      scored.push({ year: entry.y, score: totalScore, index: idx });
    }

    if (scored.length === 0) return writeCache(null);
    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    return writeCache(scored[0]!.year);
  } catch {
    return null;
  }
}

/**
 * Resolves the best verified release year for a Munowatch movie or series:
 * 1. Explicit upstream API year/date fields (`release_year`, `year`, `release_date`, ...)
 * 2. Existing curated DB `release_year` (preserved if already non-default and not forced)
 * 3. Matching title year already imported in MovieStream (e.g. YoCinema / manual entries)
 * 4. Explicit bracketed release year in title (`"Title (2022)"`)
 * 5. Authoritative title metadata lookup (with filename year used as disambiguation hint)
 * 6. Video filename (`playingurl`) release year fallback (e.g. `Movie.2022.1080p.mp4`)
 * 7. Fallback to existing year or current year.
 */
export async function resolveMunowatchReleaseYear(params: {
  title: string;
  kind: "movie" | "series";
  explicitSources?: Array<MunowatchYearFields | null | undefined> | undefined;
  playingUrl?: string | null | undefined;
  existingReleaseYear?: number | null | undefined;
  knownCatalogYearByTitle?: ReadonlyMap<string, number> | undefined;
  allowExternalLookup?: boolean | undefined;
  currentYear?: number | undefined;
}): Promise<number> {
  const currentYear = params.currentYear ?? new Date().getUTCFullYear();
  const maxYear = currentYear + 1;

  // 1. Explicit upstream API year/date field
  const explicitYear = extractMunowatchExplicitReleaseYear(...(params.explicitSources ?? []));
  if (explicitYear !== null && isValidMunowatchReleaseYear(explicitYear, maxYear)) {
    return explicitYear;
  }

  // 2. Preserve an already-curated non-default DB release year so re-syncs never overwrite it
  if (
    typeof params.existingReleaseYear === "number" &&
    isValidMunowatchReleaseYear(params.existingReleaseYear, maxYear) &&
    params.existingReleaseYear < currentYear
  ) {
    return params.existingReleaseYear;
  }

  // 3. Cross-match against already-imported catalog titles (e.g. YoCinema / manual entries)
  const normTitle = normalizeTitleForYearMatch(params.title);
  if (normTitle && params.knownCatalogYearByTitle) {
    const matched = params.knownCatalogYearByTitle.get(normTitle);
    if (typeof matched === "number" && isValidMunowatchReleaseYear(matched, maxYear)) {
      return matched;
    }
  }

  // 4. Explicit bracketed release year in title ("Title (2022)")
  const titleYear = extractReleaseYearFromTitle(params.title, maxYear);
  if (titleYear !== null) {
    return titleYear;
  }

  // Extract optional year hint from video filename (playingurl)
  const fileYear = extractReleaseYearFromPlayUrl(params.playingUrl, maxYear);

  // 5. Authoritative title lookup (resolves real movie year even when VJ stamped upload year
  //    like `Time.Cop.2026.VJ.Emmy.mp4` -> 1994, while using `fileYear` to disambiguate remakes)
  const allowLookup =
    params.allowExternalLookup ??
    !(typeof process !== "undefined" && Boolean(process.env["VITEST"]));
  if (allowLookup && params.title.trim()) {
    const lookedUp = await lookupReleaseYearByTitle(params.title, params.kind, {
      hintedYear: fileYear && fileYear < currentYear ? fileYear : null,
      maxYear,
    });
    if (lookedUp !== null) {
      return lookedUp;
    }
  }

  // 6. Fallback to video filename year if present
  if (fileYear !== null) {
    return fileYear;
  }

  // 7. Preserve existing valid year or default to current year
  if (
    typeof params.existingReleaseYear === "number" &&
    isValidMunowatchReleaseYear(params.existingReleaseYear, maxYear)
  ) {
    return params.existingReleaseYear;
  }
  return currentYear;
}

export function parseMunowatchRefFromVideoUrl(url?: string | null): MunowatchPlayRef | null {
  if (!url) return null;
  const m = /^munowatch:\/\/(movie|episode|channel|series)\/([a-zA-Z0-9_-]+)/i.exec(url.trim());
  if (!m) return null;
  const kind = (m[1] ?? "").toLowerCase();
  const id = m[2] ?? "";
  if (!id) return null;
  if (kind === "movie") return { kind: "movie", id };
  if (kind === "episode") return { kind: "episode", id };
  if (kind === "channel") return { kind: "channel", id };
  if (kind === "series") return { kind: "series", code: id };
  return null;
}

export function buildMunowatchVideoRef(ref: MunowatchPlayRef): string {
  return ref.kind === "series"
    ? `munowatch://series/${ref.code}`
    : `munowatch://${ref.kind}/${ref.id}`;
}

export function sanitizeMunowatchImageUrl(raw?: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) return `${munowatchBaseUrl()}${trimmed}`;
  return isSafeMunowatchMediaUrl(trimmed) ? trimmed : "";
}

async function readErrorBodySnippet(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.slice(0, 512).trim();
  } catch {
    await res.body?.cancel().catch(() => {});
    return "";
  }
}

async function munoFetchJson<T>(
  endpoint: string,
  options: { timeoutMs?: number; retries?: number; suppressErrorLog?: boolean } = {},
): Promise<T> {
  if (MUNOWATCH_API_DISCONNECTED) {
    throw new MunowatchApiError("Munowatch movie API is disconnected.", 410, endpoint);
  }
  const { timeoutMs = 15_000, retries = 1, suppressErrorLog = false } = options;
  const baseUrl = munowatchBaseUrl();
  const normalizedEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  const isItemEndpoint =
    normalizedEndpoint.startsWith("/movie/") ||
    normalizedEndpoint.startsWith("/serie/") ||
    normalizedEndpoint.startsWith("/series/");

  const requestHeaders: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "MovieStream/1.0 (+https://moviestream.app)",
  };

  let attempt = 0;
  let keyFailoverAttempts = 0;
  while (true) {
    attempt++;
    const activeApiKey = munowatchApiKey();
    const requestUrl = buildMunowatchRequestUrl(normalizedEndpoint, baseUrl);
    const currentHeaders: Record<string, string> = { ...requestHeaders };
    if (activeApiKey) {
      currentHeaders["X-Api-Key"] = activeApiKey;
    } else {
      delete currentHeaders["X-Api-Key"];
    }
    try {
      const res = await fetch(requestUrl, {
        method: "GET",
        headers: currentHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });
      captureQuotaFromHeaders(res.headers);
      const contentType = res.headers.get("content-type") ?? "";

      if (!res.ok) {
        const snippet = await readErrorBodySnippet(res);
        const htmlHostError = isPrimaryHtmlErrorResponse(res.status, snippet, contentType);
        const deadItem =
          !htmlHostError &&
          isItemEndpoint &&
          isMunowatchDeadItemResponse(res.status, snippet, contentType);
        if (res.status === 401 && activeApiKey) {
          markMunowatchKeyRejected(activeApiKey);
          const nextApiKey = munowatchApiKey();
          if (nextApiKey && nextApiKey !== activeApiKey && keyFailoverAttempts < 3) {
            keyFailoverAttempts++;
            continue;
          }
        }
        if (res.status === 429) {
          lastObservedQuotaRemaining = 0;
        }

        // Never retry HTTP 401 (with the same key), 429 quota exhaustion, or HTML host 404 pages
        if (!deadItem && !htmlHostError && res.status >= 500 && attempt <= retries + 1) {
          const delayMs = res.status === 502 || res.status === 503 || res.status === 504
            ? 600 * attempt
            : 400 * attempt;
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }

        const msg = formatMunowatchErrorMessage(
          res.status,
          normalizedEndpoint,
          snippet,
          contentType,
          baseUrl,
        );
        if (!suppressErrorLog && !deadItem) {
          recordMunowatchError(normalizedEndpoint, res.status, msg);
        }
        throw new MunowatchApiError(msg, res.status, normalizedEndpoint, htmlHostError);
      }

      const rawText = await res.text();
      if (isHtmlPayload(rawText, contentType)) {
        const msg = formatMunowatchErrorMessage(
          res.status,
          normalizedEndpoint,
          rawText.slice(0, 512),
          contentType,
          baseUrl,
        );
        if (!suppressErrorLog) {
          recordMunowatchError(normalizedEndpoint, 502, msg);
        }
        throw new MunowatchApiError(msg, 502, normalizedEndpoint);
      }

      try {
        return JSON.parse(rawText) as T;
      } catch {
        const msg = formatMunowatchErrorMessage(
          502,
          normalizedEndpoint,
          rawText.slice(0, 512) || "Invalid JSON payload",
          contentType,
          baseUrl,
        );
        if (!suppressErrorLog) {
          recordMunowatchError(normalizedEndpoint, 502, msg);
        }
        throw new MunowatchApiError(msg, 502, normalizedEndpoint);
      }
    } catch (err) {
      if (err instanceof MunowatchApiError) throw err;
      const msg = scrubMunowatchSecrets(
        err instanceof Error ? err.message : `Failed contacting Munowatch ${normalizedEndpoint}`,
      );
      if (attempt <= retries + 1) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
        continue;
      }
      if (!suppressErrorLog) {
        recordMunowatchError(normalizedEndpoint, 0, msg);
      }
      throw new MunowatchApiError(msg, 0, normalizedEndpoint);
    }
  }
}

export async function fetchMunowatchDashboard(): Promise<MunowatchDashboardResponse> {
  const backupOnly = isSoftwatchBackupPrimaryMode();
  if (backupOnly || isPrimaryInOutageCooldown()) {
    const { fetchSoftwatchBackupDashboard } = await import("./softwatch-backup.server");
    const backup = await fetchSoftwatchBackupDashboard(isSafeMunowatchMediaUrl);
    if (backup) return backup;
    if (backupOnly) {
      throw new MunowatchApiError("Backup streaming catalog is temporarily unavailable.", 503, "/dashboard");
    }
  }
  try {
    const primary = await munoFetchJson<MunowatchDashboardResponse>("/dashboard", {
      timeoutMs: isSoftwatchBackupEnabled() ? 2_500 : 16_000,
      retries: isSoftwatchBackupEnabled() ? 0 : 1,
      suppressErrorLog: isSoftwatchBackupEnabled(),
    });
    clearPrimaryOutageCooldown();
    return primary;
  } catch (err) {
    if (err instanceof MunowatchApiError && err.status === 404) {
      try {
        const primaryAlt = await munoFetchJson<MunowatchDashboardResponse>("/api/dashboard", {
          timeoutMs: 12_000,
          retries: 0,
          suppressErrorLog: true,
        });
        clearPrimaryOutageCooldown();
        return primaryAlt;
      } catch {
        // Rethrow the original clean /dashboard 404 error
      }
    }
    if (
      isSoftwatchBackupEnabled() &&
      err instanceof MunowatchApiError &&
      (isPrimaryOutageError(err) || err.status === 404 || err.status === 410)
    ) {
      markPrimaryOutageCooldown(isPrimaryOutageStatus(err.status) ? err.status : 502);
      const { fetchSoftwatchBackupDashboard } = await import("./softwatch-backup.server");
      const backup = await fetchSoftwatchBackupDashboard(isSafeMunowatchMediaUrl);
      if (backup) return backup;
    }
    throw err;
  }
}

export async function searchMunowatch(
  query: string,
  type: "all" | "movie" | "series" = "all",
  options: { timeoutMs?: number; retries?: number } = {},
): Promise<MunowatchSearchResponse> {
  const backupTimeout = options.timeoutMs ?? 1_500;
  const backupOnly = isSoftwatchBackupPrimaryMode();
  if (backupOnly || isPrimaryInOutageCooldown()) {
    const { searchSoftwatchBackup } = await import("./softwatch-backup.server");
    const backup = await searchSoftwatchBackup(query, type, isSafeMunowatchMediaUrl, {
      timeoutMs: backupTimeout,
    });
    if (backup) return backup;
    if (backupOnly) {
      return { query: query.trim(), type_filter: type, total: 0, movies: [], series: [] };
    }
  }
  const q = encodeURIComponent(query.trim());
  const endpoint =
    type === "all" ? `/search?q=${q}` : `/search?q=${q}&type=${encodeURIComponent(type)}`;
  try {
    const primary = await munoFetchJson<MunowatchSearchResponse>(endpoint, {
      timeoutMs: options.timeoutMs ?? (isSoftwatchBackupEnabled() ? 1_500 : 4_000),
      retries: options.retries ?? 0,
      suppressErrorLog: isSoftwatchBackupEnabled(),
    });
    clearPrimaryOutageCooldown();
    return primary;
  } catch (err) {
    if (isSoftwatchBackupEnabled() && isPrimaryOutageError(err)) {
      markPrimaryOutageCooldown(
        err instanceof MunowatchApiError && isPrimaryOutageStatus(err.status) ? err.status : 502,
      );
      const { searchSoftwatchBackup } = await import("./softwatch-backup.server");
      const backup = await searchSoftwatchBackup(query, type, isSafeMunowatchMediaUrl, {
        timeoutMs: backupTimeout,
      });
      if (backup) return backup;
    }
    throw err;
  }
}

export async function fetchMunowatchMovie(
  id: string,
  options: {
    retries?: number;
    suppressErrorLog?: boolean;
    bypassUnavailableCache?: boolean;
  } = {},
): Promise<MunowatchMovieDetail> {
  const cleanId = id.trim();
  const endpoint = `/movie/${encodeURIComponent(cleanId)}`;
  const backupOnly = isSoftwatchBackupPrimaryMode();
  if (!backupOnly && !options.bypassUnavailableCache && isMunowatchMovieUnavailable(cleanId)) {
    throw new MunowatchApiError(`Munowatch item ${cleanId} is unavailable upstream`, 404, endpoint);
  }
  if (backupOnly || isPrimaryInOutageCooldown()) {
    const { fetchSoftwatchBackupMovie } = await import("./softwatch-backup.server");
    const backup = await fetchSoftwatchBackupMovie(cleanId, isSafeMunowatchMediaUrl);
    if (backup) return backup;
    if (backupOnly) {
      throw new MunowatchApiError(`Backup item ${cleanId} was not found`, 404, endpoint);
    }
  }
  try {
    const detail = await munoFetchJson<MunowatchMovieDetail>(endpoint, {
      timeoutMs: isSoftwatchBackupEnabled() ? 2_500 : 12_000,
      retries: isSoftwatchBackupEnabled() ? 0 : (options.retries ?? 1),
      suppressErrorLog: options.suppressErrorLog ?? isSoftwatchBackupEnabled(),
    });
    clearPrimaryOutageCooldown();
    unavailableMovieIds.delete(cleanId);
    return detail;
  } catch (err) {
    if (
      isSoftwatchBackupEnabled() &&
      err instanceof MunowatchApiError &&
      (isPrimaryOutageError(err) || err.status === 404 || err.status === 410 || err.status === 500)
    ) {
      if (isPrimaryOutageError(err)) {
        markPrimaryOutageCooldown(isPrimaryOutageStatus(err.status) ? err.status : 502);
      }
      const { fetchSoftwatchBackupMovie } = await import("./softwatch-backup.server");
      const backup = await fetchSoftwatchBackupMovie(cleanId, isSafeMunowatchMediaUrl);
      if (backup) {
        unavailableMovieIds.delete(cleanId);
        return backup;
      }
    }
    if (err instanceof MunowatchApiError && !err.isHtmlHostError) {
      // Never blacklist movies on transient 502/503/504 service outages or HTML host 404s — only cache dead items
      if (isMunowatchDeadItemResponse(err.status, err.message)) {
        markMunowatchMovieUnavailable(cleanId, err.status, err.message, DEAD_MOVIE_TTL_MS);
      } else if (err.status === 500) {
        markMunowatchMovieUnavailable(cleanId, err.status, err.message, 30_000);
      }
    }
    throw err;
  }
}

export async function fetchMunowatchSeries(codeOrSlug: string): Promise<MunowatchSeriesDetail> {
  const rawId = codeOrSlug.trim();
  const backupOnly = isSoftwatchBackupPrimaryMode();
  if (backupOnly || isPrimaryInOutageCooldown()) {
    const { fetchSoftwatchBackupSeries } = await import("./softwatch-backup.server");
    const backup = await fetchSoftwatchBackupSeries(rawId, isSafeMunowatchMediaUrl);
    if (backup) return backup;
    if (backupOnly) {
      throw new MunowatchApiError(`Backup series ${rawId} was not found`, 404, `/series/${encodeURIComponent(rawId)}`);
    }
  }
  const cleanId = encodeURIComponent(rawId);
  try {
    const primary = await munoFetchJson<MunowatchSeriesDetail>(`/serie/${cleanId}`, {
      timeoutMs: isSoftwatchBackupEnabled() ? 2_500 : 20_000,
      retries: isSoftwatchBackupEnabled() ? 0 : 1,
      suppressErrorLog: isSoftwatchBackupEnabled(),
    });
    clearPrimaryOutageCooldown();
    return primary;
  } catch (err) {
    if (err instanceof MunowatchApiError && err.status === 404 && !err.isHtmlHostError) {
      try {
        const primaryAlt = await munoFetchJson<MunowatchSeriesDetail>(`/series/${cleanId}`, {
          timeoutMs: isSoftwatchBackupEnabled() ? 2_500 : 15_000,
          retries: 0,
          suppressErrorLog: true,
        });
        clearPrimaryOutageCooldown();
        return primaryAlt;
      } catch {
        // Fall through to SoftWatch backup below
      }
    }
    if (
      isSoftwatchBackupEnabled() &&
      err instanceof MunowatchApiError &&
      (isPrimaryOutageError(err) || err.status === 404 || err.status === 410)
    ) {
      if (isPrimaryOutageError(err)) {
        markPrimaryOutageCooldown(isPrimaryOutageStatus(err.status) ? err.status : 502);
      }
      const { fetchSoftwatchBackupSeries } = await import("./softwatch-backup.server");
      const backup = await fetchSoftwatchBackupSeries(rawId, isSafeMunowatchMediaUrl);
      if (backup) return backup;
    }
    throw err;
  }
}

export async function fetchMunowatchChannels(): Promise<MunowatchChannel[]> {
  const res = await munoFetchJson<MunowatchChannel[] | { channels?: MunowatchChannel[] }>(
    "/api/channels",
    { timeoutMs: 12_000, retries: 1 },
  );
  if (Array.isArray(res)) return res;
  if (res && Array.isArray(res.channels)) return res.channels;
  return [];
}

export async function fetchMunowatchDiagnostics(): Promise<MunowatchDiagnostics> {
  const baseUrl = munowatchBaseUrl();
  const probeDashboard = async (): Promise<MunowatchDashboardResponse> => {
    try {
      return await munoFetchJson<MunowatchDashboardResponse>("/dashboard", {
        timeoutMs: 8_000,
        retries: 0,
        suppressErrorLog: true,
      });
    } catch (err) {
      if (err instanceof MunowatchApiError && err.status === 404) {
        try {
          return await munoFetchJson<MunowatchDashboardResponse>("/api/dashboard", {
            timeoutMs: 8_000,
            retries: 0,
            suppressErrorLog: true,
          });
        } catch {
          // Keep original /dashboard error
        }
      }
      throw err;
    }
  };

  // Probe /dashboard first (1 quota request); only call /api/worker-status when auth/quota succeeded
  // so diagnostics never waste extra quota on 401/429 responses.
  let dashboardReachable = false;
  let dashboardErr: unknown = null;
  try {
    await probeDashboard();
    dashboardReachable = true;
  } catch (err) {
    dashboardErr = err;
  }

  let workerStatus: JsonSerializable = null;
  let workerReachable = false;
  const blockedByAuthOrQuota =
    dashboardErr instanceof MunowatchApiError &&
    (dashboardErr.status === 401 || dashboardErr.status === 429);

  if (!blockedByAuthOrQuota) {
    try {
      workerStatus = await munoFetchJson<JsonSerializable>("/api/worker-status", {
        timeoutMs: 6_000,
        retries: 0,
        suppressErrorLog: true,
      });
      workerReachable = true;
    } catch {
      workerStatus = null;
    }
  }

  const reachable = dashboardReachable || workerReachable;
  let offlineReason: string | null = null;
  let authError = false;
  let quotaExceeded = false;
  if (!dashboardReachable) {
    if (dashboardErr instanceof MunowatchApiError) {
      if (dashboardErr.status === 401) authError = true;
      if (dashboardErr.status === 429) quotaExceeded = true;
    }
    offlineReason =
      dashboardErr instanceof Error
        ? scrubMunowatchSecrets(dashboardErr.message)
        : `Munowatch upstream (${baseUrl}) is not reachable on /dashboard.`;
  }

  return {
    baseUrl,
    apiKeyConfigured: isMunowatchApiKeyConfigured(),
    authError,
    quotaExceeded,
    quotaRemaining: getMunowatchQuotaRemaining(),
    reachable,
    dashboardReachable,
    offlineReason,
    presets: null,
    audit: null,
    workerCode: workerStatus,
    workerStatus,
    checkedAt: new Date().toISOString(),
    recentErrors: getMunowatchRecentErrors(),
  };
}

const MUNOWATCH_INITIAL_PROXY_CHUNK_BYTES = 64 * 1024; // 64 KB initial probe locates EOF moov atom fast
const MUNOWATCH_STARTUP_PLAYBACK_CHUNK_BYTES = 1_572_864; // 1.5 MB startup mdat slice on Node/Vercel
const MUNOWATCH_PROGRESSIVE_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB progressive streaming slices on Node/Vercel
const MUNOWATCH_WORKERS_STARTUP_CHUNK_BYTES = 3 * 1024 * 1024; // 3 MB startup mdat slice on Cloudflare Workers
const MUNOWATCH_WORKERS_PROGRESSIVE_CHUNK_BYTES = 6 * 1024 * 1024; // 6 MB progressive slices on Cloudflare Workers (cuts proxy round-trips 3x)
const MUNOWATCH_MAX_PROXY_CHUNK_BYTES = 3_670_016; // 3.5 MB cap stays safely under Vercel's 4.5 MB serverless response limit
const MUNOWATCH_WORKERS_EOF_MOOV_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB on Cloudflare Workers for EOF moov reads / explicit bounded ranges
const MUNOWATCH_STARTUP_OFFSET_THRESHOLD_BYTES = 16 * 1024 * 1024;
const MUNOWATCH_EOF_MOOV_OFFSET_THRESHOLD_BYTES = 100 * 1024 * 1024;

function isCloudflareWorkersRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

/**
 * Bounds incoming browser `Range` headers for the Munowatch server proxy so the browser
 * NEVER downloads the whole video before playback:
 * - Byte-0 probe (`bytes=0-` or missing `Range`): 64 KB header probe
 * - Startup `mdat` slices (`start < 16 MB`): 3 MB on Workers (1.5 MB on Node/Vercel) so playback begins immediately while loading
 * - Mid-stream open-ended slices: 6 MB on Workers (2 MB on Node/Vercel) to cut Worker round-trips 3x
 * - High-offset EOF `moov` reads (`start >= 100 MB` on Workers): up to 8 MB (3.5 MB on Vercel)
 *   so non-faststart MP4 metadata resolves in a single HTTP 206 round-trip.
 */
export function boundMunowatchProxyRange(rawRange: string | null | undefined): string {
  const trimmed = rawRange?.trim() ?? "";
  if (!trimmed) {
    return `bytes=0-${MUNOWATCH_INITIAL_PROXY_CHUNK_BYTES - 1}`;
  }

  const isWorkers = isCloudflareWorkersRuntime();
  const maxExplicitChunk = isWorkers
    ? MUNOWATCH_WORKERS_EOF_MOOV_CHUNK_BYTES
    : MUNOWATCH_MAX_PROXY_CHUNK_BYTES;

  // Open-ended range: `bytes=START-`
  const openMatch = /^bytes=(\d+)-$/i.exec(trimmed);
  if (openMatch) {
    const start = Number(openMatch[1]);
    if (Number.isFinite(start) && start >= 0) {
      let chunkSize: number;
      if (start === 0) {
        chunkSize = MUNOWATCH_INITIAL_PROXY_CHUNK_BYTES;
      } else if (start < MUNOWATCH_STARTUP_OFFSET_THRESHOLD_BYTES) {
        chunkSize = isWorkers
          ? MUNOWATCH_WORKERS_STARTUP_CHUNK_BYTES
          : MUNOWATCH_STARTUP_PLAYBACK_CHUNK_BYTES;
      } else if (isWorkers && start >= MUNOWATCH_EOF_MOOV_OFFSET_THRESHOLD_BYTES) {
        chunkSize = MUNOWATCH_WORKERS_EOF_MOOV_CHUNK_BYTES;
      } else {
        chunkSize = isWorkers
          ? MUNOWATCH_WORKERS_PROGRESSIVE_CHUNK_BYTES
          : MUNOWATCH_PROGRESSIVE_CHUNK_BYTES;
      }
      return `bytes=${start}-${start + chunkSize - 1}`;
    }
  }

  // Explicit bounded range: `bytes=START-END`
  const boundedMatch = /^bytes=(\d+)-(\d+)$/i.exec(trimmed);
  if (boundedMatch) {
    const start = Number(boundedMatch[1]);
    const end = Number(boundedMatch[2]);
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end >= start) {
      const maxEnd = start + maxExplicitChunk - 1;
      return `bytes=${start}-${Math.min(end, maxEnd)}`;
    }
  }

  // Suffix range (`bytes=-N`) or multi-range: forward verbatim
  return trimmed;
}

function parseJsonPlayPayload(
  raw: unknown,
  baseUrl: string,
): {
  resolvedUrl: string;
  quality?: string | null | undefined;
  format?: "mp4" | "hls" | "webm" | "mkv" | "unknown" | undefined;
  expiresAtMs?: number | null | undefined;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const sources: Record<string, unknown>[] = [obj];
  for (const nestedKey of ["data", "movie", "episode", "video", "stream", "result"]) {
    const candidateNested = obj[nestedKey];
    if (candidateNested && typeof candidateNested === "object" && !Array.isArray(candidateNested)) {
      sources.push(candidateNested as Record<string, unknown>);
    }
  }
  const rawSourcesArr =
    (Array.isArray(obj["sources"]) ? obj["sources"] : null) ??
    (obj["data"] &&
    typeof obj["data"] === "object" &&
    Array.isArray((obj["data"] as Record<string, unknown>)["sources"])
      ? ((obj["data"] as Record<string, unknown>)["sources"] as unknown[])
      : null);
  if (rawSourcesArr) {
    for (const item of rawSourcesArr) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        sources.push(item as Record<string, unknown>);
      }
    }
  }

  const urlKeys = [
    "playingurl",
    "playing_url",
    "play_url",
    "playUrl",
    "streamurl",
    "stream_url",
    "video_url",
    "videoUrl",
    "playback_url",
    "playbackUrl",
    "hls_url",
    "hlsUrl",
    "mp4_url",
    "mp4Url",
    "url",
    "src",
    "file",
    "link",
  ];

  let candidate = "";
  let matchedObj: Record<string, unknown> = obj;
  for (const s of sources) {
    for (const k of urlKeys) {
      const val = s[k];
      if (typeof val === "string" && val.trim()) {
        candidate = val.trim();
        matchedObj = s;
        break;
      }
    }
    if (candidate) break;
  }

  if (!candidate) return null;

  try {
    const parsed = new URL(candidate, `${baseUrl}/`);
    parsed.searchParams.delete("api_key");
    let cleaned = stripMunowatchApiKeyFromRedirect(parsed.toString(), baseUrl);
    const parsedCleaned = new URL(cleaned);
    if (
      parsedCleaned.protocol === "http:" &&
      parsedCleaned.hostname.toLowerCase().endsWith(".b-cdn.net")
    ) {
      parsedCleaned.protocol = "https:";
      cleaned = parsedCleaned.toString();
    }
    if (!isSafeMunowatchMediaUrl(cleaned)) return null;

    const rawQuality =
      typeof matchedObj["quality"] === "string"
        ? matchedObj["quality"]
        : typeof matchedObj["resolution"] === "string"
          ? matchedObj["resolution"]
          : typeof obj["quality"] === "string"
            ? obj["quality"]
            : null;
    const rawFormat =
      typeof matchedObj["format"] === "string"
        ? matchedObj["format"]
        : typeof matchedObj["type"] === "string"
          ? matchedObj["type"]
          : null;
    const rawExpires =
      matchedObj["expires_at"] ??
      matchedObj["expiresAt"] ??
      matchedObj["expires"] ??
      matchedObj["exp"] ??
      obj["expires_at"] ??
      obj["expiresAt"] ??
      null;

    let expiresAtMs: number | null = null;
    if (typeof rawExpires === "number" && Number.isFinite(rawExpires) && rawExpires > 0) {
      expiresAtMs = rawExpires > 1_000_000_000_000 ? rawExpires : rawExpires * 1000;
    } else if (typeof rawExpires === "string" && rawExpires.trim()) {
      const num = Number(rawExpires.trim());
      if (Number.isFinite(num) && num > 0) {
        expiresAtMs = num > 1_000_000_000_000 ? num : num * 1000;
      } else {
        const parsedTs = Date.parse(rawExpires.trim());
        if (Number.isFinite(parsedTs)) expiresAtMs = parsedTs;
      }
    }

    let format: "mp4" | "hls" | "webm" | "mkv" | "unknown" | undefined;
    if (rawFormat) {
      const f = rawFormat.trim().toLowerCase();
      if (f.includes("hls") || f.includes("m3u8")) format = "hls";
      else if (f.includes("mp4")) format = "mp4";
      else if (f.includes("webm")) format = "webm";
      else if (f.includes("mkv")) format = "mkv";
    }

    return {
      resolvedUrl: cleaned,
      quality: rawQuality,
      format,
      expiresAtMs,
    };
  } catch {
    return null;
  }
}

function parseRetryAfterHeaderMs(headers: Headers): number | undefined {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) {
    const sec = Number(raw);
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : undefined;
  }
  const ts = Date.parse(raw);
  if (Number.isFinite(ts)) {
    const delta = ts - Date.now();
    return delta > 0 ? delta : undefined;
  }
  return undefined;
}

function isDirectVideoContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith("video/") ||
    lower.includes("mpegurl") ||
    lower.includes("x-mpegurl") ||
    lower.includes("application/octet-stream")
  );
}

export async function resolveMunowatchPlayRecord(
  munowatchId: string,
  options: { forceRefresh?: boolean } = {},
) {
  if (MUNOWATCH_API_DISCONNECTED) {
    return {
      entry: null,
      cacheStatus: "failed" as const,
      resolutionMs: 0,
      apiFetchMs: null,
      upstreamStatus: 410,
      failureReason: "MunoWatch movie API is disconnected.",
      urlExpired: false,
      attempts: 0,
    };
  }

  const {
    detectStreamFormat,
    getOrResolveCachedStreamLink,
    isStreamUrlExpiredOrExpiring,
    isValidMunowatchContentId,
  } = await import("./stream-link-cache.server");

  const cleanId = munowatchId.trim();
  if (!isValidMunowatchContentId(cleanId)) {
    return {
      entry: null,
      cacheStatus: "failed" as const,
      resolutionMs: 0,
      apiFetchMs: null,
      upstreamStatus: 400,
      failureReason: "Invalid MunoWatch content ID.",
      urlExpired: false,
      attempts: 0,
    };
  }

  const backupOnly = isSoftwatchBackupPrimaryMode();
  if (!backupOnly && !options.forceRefresh && isMunowatchMovieUnavailable(cleanId)) {
    const prev = unavailableMovieIds.get(cleanId);
    return {
      entry: null,
      cacheStatus: "failed" as const,
      resolutionMs: 0,
      apiFetchMs: null,
      upstreamStatus: prev?.status ?? 404,
      failureReason: prev?.reason ?? "Title is currently marked unavailable upstream.",
      urlExpired: false,
      attempts: 0,
    };
  }

  if (options.forceRefresh) {
    unavailableMovieIds.delete(cleanId);
  }

  // 0ms fast-path in backup-primary mode: resolve directly from SoftWatch's in-memory/snapshot
  // index BEFORE awaiting an external L2 Upstash Redis round-trip (saves 150–650ms on cold start).
  if (backupOnly && !options.forceRefresh) {
    const { lookupSoftwatchBackupStreamFast } = await import("./softwatch-backup.server");
    const fastHit = lookupSoftwatchBackupStreamFast(cleanId, isSafeMunowatchMediaUrl);
    if (fastHit && !isStreamUrlExpiredOrExpiring(fastHit.resolvedUrl)) {
      const nowMs = Date.now();
      const { extractStreamUrlExpirationMs, seedCachedStreamLink } = await import(
        "./stream-link-cache.server"
      );
      const { expiresAtMs } = extractStreamUrlExpirationMs(fastHit.resolvedUrl, { nowMs });
      if (expiresAtMs > nowMs + 15_000) {
        const format = detectStreamFormat(fastHit.resolvedUrl);
        void seedCachedStreamLink({
          movieId: cleanId,
          resolvedUrl: fastHit.resolvedUrl,
          quality: fastHit.quality,
          format,
          expiresAtMs,
          sourceEndpoint: fastHit.sourceEndpoint,
          validateUrl: isSafeMunowatchMediaUrl,
          skipRedis: true,
        }).catch(() => {});
        return {
          entry: {
            movieId: cleanId,
            resolvedUrl: fastHit.resolvedUrl,
            format,
            quality: fastHit.quality ?? "1080p",
            fetchedAt: new Date(nowMs).toISOString(),
            fetchedAtMs: nowMs,
            expiresAt: new Date(expiresAtMs).toISOString(),
            expiresAtMs,
            status: "valid" as const,
            sourceEndpoint: fastHit.sourceEndpoint,
          },
          cacheStatus: "hit-l1" as const,
          resolutionMs: 0,
          apiFetchMs: null,
          upstreamStatus: null,
          failureReason: null,
          urlExpired: false,
          attempts: 0,
        };
      }
    }
  }

  let detailFallbackExhausted = false;

  return getOrResolveCachedStreamLink({
    movieId: cleanId,
    forceRefresh: options.forceRefresh,
    maxRetries: backupOnly ? 0 : 2,
    retryBaseDelayMs: 400,
    validateUrl: isSafeMunowatchMediaUrl,
    fetcher: async () => {
      let backupPlayChecked = false;
      const trySoftwatchBackup = async () => {
        if (!isSoftwatchBackupEnabled() || backupPlayChecked) return null;
        backupPlayChecked = true;
        const { resolveSoftwatchBackupPlayUrl } = await import("./softwatch-backup.server");
        const backupHit = await resolveSoftwatchBackupPlayUrl(cleanId, isSafeMunowatchMediaUrl, {
          forceRefresh: Boolean(options.forceRefresh),
        });
        if (backupHit && !isStreamUrlExpiredOrExpiring(backupHit.resolvedUrl)) {
          unavailableMovieIds.delete(cleanId);
          return {
            resolvedUrl: backupHit.resolvedUrl,
            quality: backupHit.quality ?? null,
            sourceEndpoint: backupHit.sourceEndpoint,
          };
        }
        return null;
      };

      // Rely strictly on SoftWatch backup first when backup-primary mode is active or primary is in outage cooldown
      if (backupOnly || isPrimaryInOutageCooldown()) {
        const backupHit = await trySoftwatchBackup();
        if (backupHit) return backupHit;
        if (backupOnly) {
          return null;
        }
      }

      const baseUrl = munowatchBaseUrl();
      let deadItemUpstream = false;
      let deferredRetryableError:
        | (Error & { status?: number; retryable?: boolean; retryAfterMs?: number; reason?: string })
        | null = null;

      let keyFailoverAttempts = 0;
      while (true) {
        const apiKey = munowatchApiKey();
        const targetUrl = buildMunowatchRequestUrl(
          `/movie/${encodeURIComponent(cleanId)}/play`,
          baseUrl,
        );

        let res: Response;
        try {
          res = await fetch(targetUrl, {
            method: "GET",
            headers: {
              Accept: "application/json,video/*,application/vnd.apple.mpegurl,*/*",
              ...(apiKey ? { "X-Api-Key": apiKey } : {}),
            },
            redirect: "manual",
            signal: AbortSignal.timeout(isSoftwatchBackupEnabled() ? 2_500 : 10_000),
          });
        } catch (netErr) {
          const isTimeout =
            netErr instanceof Error &&
            (netErr.name === "TimeoutError" || netErr.name === "AbortError");
          const msg = scrubMunowatchSecrets(
            isTimeout
              ? `MunoWatch /movie/${cleanId}/play timed out after 10s`
              : netErr instanceof Error
                ? netErr.message
                : "Network error contacting MunoWatch",
          );
          recordMunowatchError(`/movie/${cleanId}/play`, isTimeout ? 408 : 0, msg);
          const err = new Error(msg) as Error & {
            status?: number;
            retryable?: boolean;
            reason?: string;
          };
          err.status = isTimeout ? 408 : 0;
          err.retryable = true;
          err.reason = msg;
          deferredRetryableError = err;
          break;
        }

        captureQuotaFromHeaders(res.headers);

        // 1. Standard 3xx redirect from /movie/{id}/play -> playable CDN URL
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get("location");
          const cacheControl = res.headers.get("cache-control");
          const responseExpiresHeader = res.headers.get("expires");
          await res.body?.cancel().catch(() => {});
          if (loc) {
            let candidate = stripMunowatchApiKeyFromRedirect(
              new URL(loc, `${baseUrl}/`).toString(),
              baseUrl,
            );
            try {
              const parsedCandidate = new URL(candidate);
              if (
                parsedCandidate.protocol === "http:" &&
                parsedCandidate.hostname.toLowerCase().endsWith(".b-cdn.net")
              ) {
                parsedCandidate.protocol = "https:";
                candidate = parsedCandidate.toString();
              }
            } catch {
              // keep candidate as-is
            }
            if (isSafeMunowatchMediaUrl(candidate)) {
              return {
                resolvedUrl: candidate,
                cacheControl,
                responseExpiresHeader,
                sourceEndpoint: "/movie/{id}/play",
              };
            }
          }
          break;
        }

        if (res.ok) {
          const ct = res.headers.get("content-type") ?? "";
          const cacheControl = res.headers.get("cache-control");
          const responseExpiresHeader = res.headers.get("expires");
          // 2a. Direct 200 OK JSON payload returned by /movie/{id}/play
          if (ct.toLowerCase().includes("json")) {
            const jsonBody = await res.json().catch(() => null);
            const parsed = parseJsonPlayPayload(jsonBody, baseUrl);
            if (parsed) {
              return {
                ...parsed,
                cacheControl,
                responseExpiresHeader,
                sourceEndpoint: "/movie/{id}/play",
              };
            }
            break;
          }
          // 2b. Direct 200 OK binary/HLS media stream returned directly by /movie/{id}/play
          if (isDirectVideoContentType(ct)) {
            await res.body?.cancel().catch(() => {});
            const cleanDirectPlayUrl = stripMunowatchApiKeyFromRedirect(targetUrl, baseUrl);
            if (isSafeMunowatchMediaUrl(cleanDirectPlayUrl)) {
              return {
                resolvedUrl: cleanDirectPlayUrl,
                contentType: ct,
                format: detectStreamFormat(cleanDirectPlayUrl, ct),
                cacheControl,
                responseExpiresHeader,
                sourceEndpoint: "/movie/{id}/play",
              };
            }
            break;
          }
          // Non-JSON / HTML 200 response — cancel body and try /movie/{id} fallback
          await res.body?.cancel().catch(() => {});
          break;
        }

        const snippet = await readErrorBodySnippet(res);
        const responseCt = res.headers.get("content-type") ?? "";
        const htmlHostError = isPrimaryHtmlErrorResponse(res.status, snippet, responseCt);
        const formattedMsg = formatMunowatchErrorMessage(
          res.status,
          `/movie/${cleanId}/play`,
          snippet,
          responseCt,
          baseUrl,
        );

        // Failover to alternate configured key on HTTP 401 before giving up
        if (res.status === 401 && apiKey) {
          markMunowatchKeyRejected(apiKey);
          const nextApiKey = munowatchApiKey();
          if (nextApiKey && nextApiKey !== apiKey && keyFailoverAttempts < 2) {
            keyFailoverAttempts += 1;
            continue;
          }
        }

        if (res.status === 401 || res.status === 403) {
          deadItemUpstream = true;
          recordMunowatchError(`/movie/${cleanId}/play`, res.status, formattedMsg);
          const err = new Error(formattedMsg) as Error & {
            status?: number;
            retryable?: boolean;
            reason?: string;
          };
          err.status = res.status;
          err.retryable = false;
          err.reason = formattedMsg;
          throw err;
        }

        if (res.status === 429) {
          const retryAfterMs = parseRetryAfterHeaderMs(res.headers);
          const isQuotaDepleted =
            lastObservedQuotaRemaining === 0 || /quota|limit\s+exhausted|refill/i.test(snippet);
          recordMunowatchError(`/movie/${cleanId}/play`, 429, formattedMsg);
          const err = new Error(formattedMsg) as Error & {
            status?: number;
            retryable?: boolean;
            retryAfterMs?: number;
            reason?: string;
          };
          err.status = 429;
          err.retryable = !isQuotaDepleted && Boolean(retryAfterMs && retryAfterMs <= 3_000);
          if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
          err.reason = formattedMsg;
          throw err;
        }

        // Domain-wide HTML 404/410/5xx page (e.g. Cloud Run "404 Page not found"): treat as primary outage, never as a deleted title
        if (htmlHostError) {
          recordMunowatchError(`/movie/${cleanId}/play`, 502, formattedMsg);
          const err = new Error(formattedMsg) as Error & {
            status?: number;
            retryable?: boolean;
            reason?: string;
          };
          err.status = 502;
          err.retryable = false;
          err.reason = formattedMsg;
          deferredRetryableError = err;
          break;
        }

        if (isMunowatchDeadItemResponse(res.status, snippet, responseCt)) {
          // Before blacklisting a title on primary 404/410/dead-500, check SoftWatch backup (handles backup-only IDs)
          const backupHit = await trySoftwatchBackup();
          if (backupHit) return backupHit;

          deadItemUpstream = true;
          markMunowatchMovieUnavailable(cleanId, res.status, snippet || "Unavailable upstream");
          const err = new Error(formattedMsg) as Error & {
            status?: number;
            retryable?: boolean;
            reason?: string;
          };
          err.status = res.status;
          err.retryable = false;
          err.reason = formattedMsg;
          throw err;
        }

        if (res.status >= 500 || res.status === 408) {
          recordMunowatchError(`/movie/${cleanId}/play`, res.status, formattedMsg);
          const retryAfterMs = parseRetryAfterHeaderMs(res.headers);
          const err = new Error(formattedMsg) as Error & {
            status?: number;
            retryable?: boolean;
            retryAfterMs?: number;
            reason?: string;
          };
          err.status = res.status;
          err.retryable = true;
          if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
          err.reason = formattedMsg;
          deferredRetryableError = err;
          break;
        }

        break;
      }

      if (deadItemUpstream) {
        return null;
      }

      // Immediately fail over to SoftWatch backup when primary /play returned a host-wide outage
      // (502/503/504/408/0 or HTML 404) instead of making a second doomed primary /movie/{id} request.
      if (
        deferredRetryableError &&
        isSoftwatchBackupEnabled() &&
        isPrimaryOutageStatus(deferredRetryableError.status)
      ) {
        markPrimaryOutageCooldown(deferredRetryableError.status);
        const backupHit = await trySoftwatchBackup();
        if (backupHit) return backupHit;
        // Skip redundant primary /movie/{id} fallback when primary host is in outage and backup already missed
        detailFallbackExhausted = true;
      }

      // 3. Fallback to /movie/{id} metadata endpoint when /movie/{id}/play did not return a playable URL
      //    (also rescues playback if /movie/{id}/play is degraded while /movie/{id} holds a valid CDN playingurl).
      //    Attempt at most once per resolution call so retries during a host-wide 503 outage do not double-hammer upstream.
      if (!detailFallbackExhausted) {
        try {
          const detail = await fetchMunowatchMovie(cleanId, {
            retries: 0,
            suppressErrorLog: true,
          });
          const playing = detail.playingurl?.trim() || "";
          if (isSafeMunowatchMediaUrl(playing) && !isStreamUrlExpiredOrExpiring(playing)) {
            return {
              resolvedUrl: playing,
              quality: detail.quality ?? null,
              sourceEndpoint: "/movie/{id}",
            };
          }
          const streamRaw = detail.streamurl?.trim() || "";
          if (streamRaw) {
            try {
              const parsedStream = new URL(streamRaw, `${baseUrl}/`);
              parsedStream.searchParams.delete("api_key");
              const resolvedStream = stripMunowatchApiKeyFromRedirect(
                parsedStream.toString(),
                baseUrl,
              );
              if (
                isSafeMunowatchMediaUrl(resolvedStream) &&
                !isStreamUrlExpiredOrExpiring(resolvedStream)
              ) {
                return {
                  resolvedUrl: resolvedStream,
                  quality: detail.quality ?? null,
                  sourceEndpoint: "/movie/{id}",
                };
              }
            } catch {
              // ignore malformed streamurl
            }
          }
        } catch {
          // Fallback also failed (e.g., host-wide 503) — skip repeating it on retry attempts
          detailFallbackExhausted = true;
        }
      }

      if (deferredRetryableError) {
        if (
          isSoftwatchBackupEnabled() &&
          isPrimaryOutageStatus(deferredRetryableError.status)
        ) {
          markPrimaryOutageCooldown(deferredRetryableError.status);
          const backupHit = await trySoftwatchBackup();
          if (backupHit) return backupHit;
        }
        throw deferredRetryableError;
      }
      return null;
    },
  });
}

export async function resolveMunowatchPlayUrl(
  munowatchId: string,
  options: { forceRefresh?: boolean } = {},
): Promise<string | null> {
  const result = await resolveMunowatchPlayRecord(munowatchId, options);
  return result.entry?.resolvedUrl ?? null;
}

export async function invalidateMunowatchPlayUrl(
  munowatchId: string,
  options: { markExpired?: boolean } = {},
): Promise<void> {
  const { invalidateCachedStreamLink } = await import("./stream-link-cache.server");
  await invalidateCachedStreamLink(munowatchId.trim(), options);
}

/**
 * Seeds the backend streaming link cache with a verified direct CDN URL already returned by `/movie/:id`
 * so synced or repaired titles start playing immediately without a cold `/play` hop.
 * Strictly honors URL expiration timestamps and rejects unsafe URLs.
 */
export async function seedMunowatchPlayUrlCache(
  munowatchId: string,
  directUrl: string,
  options: { quality?: string | null; expiresAtMs?: number | null; memoryOnly?: boolean } = {},
): Promise<void> {
  const { seedCachedStreamLink } = await import("./stream-link-cache.server");
  await seedCachedStreamLink({
    movieId: munowatchId,
    resolvedUrl: directUrl,
    quality: options.quality,
    expiresAtMs: options.expiresAtMs,
    sourceEndpoint: "/movie/{id}",
    validateUrl: isSafeMunowatchMediaUrl,
    skipRedis: options.memoryOnly,
  });
}

export async function resolveMunowatchSeriesPlayUrl(
  seriesCode: string,
  seasonNumber = 1,
  episodeNumber = 1,
  options: { forceRefresh?: boolean } = {},
): Promise<{ cdnUrl: string; episodeId: string; expiresAtMs?: number | null } | null> {
  if (MUNOWATCH_API_DISCONNECTED) return null;
  const cleanCode = seriesCode.trim();
  if (!cleanCode) return null;

  const { isStreamUrlExpiredOrExpiring, isValidMunowatchContentId } = await import(
    "./stream-link-cache.server"
  );
  if (!isValidMunowatchContentId(cleanCode)) return null;

  const { playUrlCache } = await import("./cache.server");
  const epMapCacheKey = `munowatch:series-epmap:v2:${cleanCode}:s${seasonNumber}:e${episodeNumber}`;
  if (options.forceRefresh) {
    playUrlCache.invalidate(epMapCacheKey);
  }

  // 1. Resolve (seriesCode, season, episode) -> canonical episodeId (cached safely; never caches expiring CDN URLs directly)
  const epId = await playUrlCache.getOrLoad<string | null>(
    epMapCacheKey,
    async () => {
      const detail = await fetchMunowatchSeries(cleanCode).catch(() => null);
      if (!detail) return null;
      const flatEpisodes: Array<
        MunowatchSeriesEpisode & { parsedSeason: number; parsedEpisode: number }
      > = [];
      for (const s of detail.seasons ?? []) {
        const sNum = Number(s.season ?? s.season_number ?? 1) || 1;
        for (const ep of s.episodes ?? []) {
          flatEpisodes.push({
            ...ep,
            parsedSeason: Number(ep.season ?? ep.season_number ?? sNum) || sNum,
            parsedEpisode: Number(ep.episode ?? ep.episode_number ?? 1) || 1,
          });
        }
      }
      for (const ep of detail.episodes ?? []) {
        flatEpisodes.push({
          ...ep,
          parsedSeason: Number(ep.season ?? ep.season_number ?? 1) || 1,
          parsedEpisode: Number(ep.episode ?? ep.episode_number ?? 1) || 1,
        });
      }

      const target =
        flatEpisodes.find(
          (e) => e.parsedSeason === seasonNumber && e.parsedEpisode === episodeNumber,
        ) ?? flatEpisodes[0];
      if (!target?.id) return null;

      const resolvedEpId = String(target.id).trim();
      const directField = target.playingurl?.trim() || target.streamurl?.trim() || "";
      if (isSafeMunowatchMediaUrl(directField) && !isStreamUrlExpiredOrExpiring(directField)) {
        await seedMunowatchPlayUrlCache(resolvedEpId, directField).catch(() => {});
      }
      return resolvedEpId || null;
    },
    {
      ttlMs: 1000 * 60 * 15,
      staleTtlMs: 0,
      allowDistributed: true,
    },
  );

  if (!epId) {
    playUrlCache.invalidate(epMapCacheKey);
    if (isSoftwatchBackupPrimaryMode()) {
      return null;
    }
    // Fallback probe: check `/serie/{code}/play` directly in case upstream redirects series codes directly
    try {
      const baseUrl = munowatchBaseUrl();
      const apiKey = munowatchApiKey();
      const directUrl = buildMunowatchRequestUrl(
        `/serie/${encodeURIComponent(cleanCode)}/play`,
        baseUrl,
      );
      const res = await fetch(directUrl, {
        method: "GET",
        headers: apiKey ? { "X-Api-Key": apiKey } : {},
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (loc) {
          const candidate = stripMunowatchApiKeyFromRedirect(
            new URL(loc, `${baseUrl}/`).toString(),
            baseUrl,
          );
          if (isSafeMunowatchMediaUrl(candidate) && !isStreamUrlExpiredOrExpiring(candidate)) {
            return { cdnUrl: candidate, episodeId: cleanCode };
          }
        }
      } else {
        await res.body?.cancel().catch(() => {});
      }
    } catch {
      // ignore
    }
    return null;
  }

  // 2. Always resolve the episode's playable URL through the expiration-aware L1+L2 Redis stream link cache
  const playRecord = await resolveMunowatchPlayRecord(
    epId,
    options.forceRefresh ? { forceRefresh: true } : {},
  );
  if (!playRecord.entry?.resolvedUrl) return null;
  return {
    cdnUrl: playRecord.entry.resolvedUrl,
    episodeId: epId,
    expiresAtMs: playRecord.entry.expiresAtMs,
  };
}

export async function seedMunowatchChannelPlayUrlCache(
  channelId: string,
  directUrl: string,
): Promise<void> {
  const cleanId = channelId.trim();
  const cleanUrl = directUrl.trim();
  if (!cleanId || !isSafeMunowatchMediaUrl(cleanUrl)) return;
  const { playUrlCache } = await import("./cache.server");
  const cacheKey = `munowatch:channel:v1:${cleanId}`;
  playUrlCache.invalidate(cacheKey);
  await playUrlCache.getOrLoad<string | null>(
    cacheKey,
    async () => cleanUrl,
    {
      ttlMs: 1000 * 60 * 10,
      staleTtlMs: 1000 * 60 * 20,
      estimateBytes: (val) => (typeof val === "string" ? val.length * 2 + 64 : 64),
    },
  );
}

export async function resolveMunowatchChannelPlayUrl(
  channelId: string,
  options: { forceRefresh?: boolean } = {},
): Promise<string | null> {
  if (MUNOWATCH_API_DISCONNECTED) return null;
  const cleanId = channelId.trim();
  if (!cleanId) return null;
  const { playUrlCache } = await import("./cache.server");
  const cacheKey = `munowatch:channel:v1:${cleanId}`;
  if (options.forceRefresh) {
    playUrlCache.invalidate(cacheKey);
  }

  const resolved = await playUrlCache.getOrLoad<string | null>(
    cacheKey,
    async () => {
      const channels = await fetchMunowatchChannels().catch(() => []);
      const match = channels.find((c) => c.id === cleanId);
      if (match?.playingurl && isSafeMunowatchMediaUrl(match.playingurl)) {
        return match.playingurl.trim();
      }
      return null;
    },
    { ttlMs: 1000 * 60 * 10, staleTtlMs: 1000 * 60 * 20 },
  );

  if (!resolved) {
    playUrlCache.invalidate(cacheKey);
  }
  return resolved;
}

let ephemeralDevMunowatchSecret: string | null = null;
let warnedMissingExplicitTicketSecret = false;

function isServerlessProductionRuntime(): boolean {
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    return true;
  }
  if (typeof process === "undefined" || !process.env) return false;
  if (process.env["VITEST"]) return false;
  return (
    process.env["VERCEL"] === "1" ||
    process.env["VERCEL_ENV"] === "production" ||
    process.env["VERCEL_ENV"] === "preview" ||
    process.env["NODE_ENV"] === "production"
  );
}

/** Reports which server secret is backing playback ticket signing (never returns any secret value). */
export function getMunowatchTicketSecretStatus(): {
  configuredExplicitly: boolean;
  source: string | null;
  deterministic: boolean;
  isProduction: boolean;
} {
  const isProd = isServerlessProductionRuntime();
  if (getServerEnv("MUNOWATCH_TICKET_SECRET")) {
    return {
      configuredExplicitly: true,
      source: "MUNOWATCH_TICKET_SECRET",
      deterministic: true,
      isProduction: isProd,
    };
  }
  for (const fallback of [
    "PLAYBACK_TICKET_SECRET",
    "SUPABASE_SERVICE_ROLE_KEY",
    "MUNOWATCH_API_KEY",
  ] as const) {
    if (getServerEnv(fallback)) {
      return {
        configuredExplicitly: false,
        source: fallback,
        deterministic: true,
        isProduction: isProd,
      };
    }
  }
  return {
    configuredExplicitly: false,
    source: null,
    deterministic: false,
    isProduction: isProd,
  };
}

function getMunowatchTicketBaseSecret(): string {
  // Always use the configured deterministic secret across all Vercel serverless instances
  // so tickets signed in Container A always verify in Container B.
  const explicit = getServerEnv("MUNOWATCH_TICKET_SECRET");
  if (explicit) return explicit;

  const fallback =
    getServerEnv("PLAYBACK_TICKET_SECRET") ||
    getServerEnv("SUPABASE_SERVICE_ROLE_KEY") ||
    getServerEnv("MUNOWATCH_API_KEY");
  if (fallback) {
    if (isServerlessProductionRuntime() && !warnedMissingExplicitTicketSecret) {
      warnedMissingExplicitTicketSecret = true;
      console.warn(
        "[MovieStream:TicketSecret] MUNOWATCH_TICKET_SECRET is not set explicitly; deriving deterministic key from fallback server secret. Set MUNOWATCH_TICKET_SECRET in Vercel Production Environment Variables.",
      );
    }
    return fallback;
  }

  // Never generate per-instance random secrets in Vercel/production — that breaks cross-instance playback!
  if (isServerlessProductionRuntime()) {
    throw new Error(
      "MUNOWATCH_TICKET_SECRET is not configured in production environment variables.",
    );
  }

  if (!ephemeralDevMunowatchSecret) {
    ephemeralDevMunowatchSecret = crypto.randomBytes(32).toString("hex");
  }
  return ephemeralDevMunowatchSecret;
}

function getMunowatchTicketSecret(): Buffer {
  return crypto
    .createHmac("sha256", getMunowatchTicketBaseSecret())
    .update("moviestream:munowatch-ticket:v1")
    .digest();
}

function getMunowatchSealKey(): Buffer {
  return crypto
    .createHmac("sha256", getMunowatchTicketBaseSecret())
    .update("moviestream:munowatch-seal:v1")
    .digest();
}

/**
 * Encrypts a resolved upstream CDN URL with AES-256-GCM so cold serverless instances
 * handling `/api/munowatch/play` Range requests can start streaming in <1ms without
 * repeating an upstream MunoWatch `/movie/{id}/play` call, while keeping the URL opaque.
 */
export function sealMunowatchUpstreamUrl(rawUrl: string): string | undefined {
  if (!rawUrl || !isSafeMunowatchMediaUrl(rawUrl)) return undefined;
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", getMunowatchSealKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(rawUrl, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ciphertext]).toString("base64url");
  } catch {
    return undefined;
  }
}

export function unsealMunowatchUpstreamUrl(sealed: string | null | undefined): string | null {
  if (!sealed || typeof sealed !== "string") return null;
  try {
    const raw = Buffer.from(sealed, "base64url");
    if (raw.length < 12 + 16 + 8) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", getMunowatchSealKey(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return isSafeMunowatchMediaUrl(plain) ? plain : null;
  } catch {
    return null;
  }
}

export type MunowatchPlaybackTicketPayload = {
  kind: "movie" | "episode" | "channel" | "series";
  munowatchId: string;
  season?: number | null;
  episode?: number | null;
  userId: string;
  isFreePreview: boolean;
  /** Optional AES-256-GCM encrypted upstream CDN URL hint (server-readable only). */
  sealedUrl?: string | undefined;
  /** Optional expiration epoch (ms) of the sealed CDN URL so `/api/munowatch/play` skips stale URLs immediately. */
  sealedUrlExpMs?: number | undefined;
  /** Issued-at epoch (seconds), HMAC-signed inside the ticket payload. */
  iat?: number | undefined;
  exp: number;
};

export type MunowatchTicketVerificationResult =
  | { ok: true; payload: MunowatchPlaybackTicketPayload }
  | {
      ok: false;
      reason:
        | "missing"
        | "malformed"
        | "invalid_signature"
        | "expired"
        | "invalid_payload"
        | "secret_unconfigured";
    };

export function signMunowatchTicket(payload: MunowatchPlaybackTicketPayload): string {
  const stamped: MunowatchPlaybackTicketPayload =
    payload.iat !== undefined
      ? payload
      : { ...payload, iat: Math.floor(Date.now() / 1000) };
  const data = Buffer.from(JSON.stringify(stamped)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getMunowatchTicketSecret())
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

export function verifyMunowatchTicketDetailed(ticket: string): MunowatchTicketVerificationResult {
  if (!ticket || !ticket.trim()) {
    return { ok: false, reason: "missing" };
  }
  const parts = ticket.split(".");
  if (parts.length !== 2) return { ok: false, reason: "malformed" };
  const [data, sig] = parts;
  if (!data || !sig) return { ok: false, reason: "malformed" };

  let secret: Buffer;
  try {
    secret = getMunowatchTicketSecret();
  } catch {
    return { ok: false, reason: "secret_unconfigured" };
  }

  const expected = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  try {
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, reason: "invalid_signature" };
    }
    const parsed = JSON.parse(
      Buffer.from(data, "base64url").toString("utf8"),
    ) as MunowatchPlaybackTicketPayload;
    if (!parsed?.munowatchId || !parsed?.userId || !parsed?.kind || !parsed?.exp) {
      return { ok: false, reason: "invalid_payload" };
    }
    if (parsed.exp < Math.floor(Date.now() / 1000)) {
      return { ok: false, reason: "expired" };
    }
    return { ok: true, payload: parsed };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}

export function verifyMunowatchTicket(ticket: string): MunowatchPlaybackTicketPayload | null {
  const result = verifyMunowatchTicketDetailed(ticket);
  return result.ok ? result.payload : null;
}
