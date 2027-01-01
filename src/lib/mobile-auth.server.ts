// Shared authentication and response utilities for MovieStream Mobile REST API endpoints.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { isCdnEligiblePath } from "@/lib/cdn";
import { getBunnyCdnOriginServer, getPublicSiteOrigin } from "@/lib/env.server";
import { buildStrictCorsHeaders } from "@/lib/http-security.server";
import { normaliseUgPhone } from "@/lib/subscription-rules";

export type MobileAuthUser = {
  userId: string;
  email: string | null;
  token: string;
};

/**
 * Generates normalized Ugandan phone number candidates (+256..., 256..., 0...)
 * so mobile users can sign in with any common phone formatting.
 */
export function buildPhoneLookupCandidates(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const set = new Set<string>([trimmed]);
  const compact = trimmed.replace(/[\s()-]/g, "");
  if (compact) set.add(compact);

  const normalized = normaliseUgPhone(trimmed);
  if (normalized) {
    set.add(normalized); // +2567XXXXXXXX
    const noPlus = normalized.replace(/^\+/, "");
    set.add(noPlus); // 2567XXXXXXXX
    if (noPlus.startsWith("256") && noPlus.length === 12) {
      set.add(`0${noPlus.slice(3)}`); // 07XXXXXXXX
    }
  }

  return Array.from(set);
}

function buildCorsHeaders(request?: Request): Record<string, string> {
  return buildStrictCorsHeaders(request, ["GET", "POST", "OPTIONS"]);
}

export function mobileJson(body: unknown, status = 200, request?: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "cdn-cache-control": "no-store",
      pragma: "no-cache",
      ...buildCorsHeaders(request),
    },
  });
}

export function mobileOptions(request?: Request): Response {
  return new Response(null, {
    status: 204,
    headers: buildCorsHeaders(request),
  });
}

/**
 * Resolves the reachable origin of the actual incoming mobile API request
 * (`x-forwarded-host` -> `host` -> `request.url`) so Android clients connected to
 * Vercel, AI Studio Preview, a custom domain, or local dev always receive asset,
 * stream, and download URLs on the exact host they successfully reached.
 */
export function getMobileRequestOrigin(request: Request): string {
  try {
    const forwardedHost = request.headers
      .get("x-forwarded-host")
      ?.split(",")[0]
      ?.trim()
      ?.replace(/^https?:\/\//i, "");
    const hostHeader = request.headers.get("host")?.split(",")[0]?.trim();
    const rawHost = forwardedHost || hostHeader;

    if (rawHost && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(rawHost)) {
      const hostOnly = (rawHost.split(":")[0] ?? rawHost).toLowerCase();
      const isLocal =
        hostOnly === "localhost" ||
        hostOnly === "127.0.0.1" ||
        hostOnly === "10.0.2.2" ||
        hostOnly === "0.0.0.0" ||
        hostOnly.endsWith(".local");
      const rawProto = request.headers
        .get("x-forwarded-proto")
        ?.split(",")[0]
        ?.trim()
        .toLowerCase();
      const proto = isLocal
        ? rawProto === "https"
          ? "https"
          : "http"
        : rawProto === "http" && hostOnly.startsWith("192.168.")
          ? "http"
          : "https";
      const normalizedHost = proto === "https" && rawHost.endsWith(":80") ? hostOnly : rawHost;
      return new URL(`${proto}://${normalizedHost}`).origin;
    }

    const parsed = new URL(request.url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // fall back to configured public site origin below
  }

  return getPublicSiteOrigin(request);
}

/**
 * Resolves a relative API/asset path (e.g. `/api/yocinema/image?...` or `/images/...`) to an
 * absolute URL so native mobile HTTP clients (Coil, Media3 ExoPlayer, DownloadManager) can fetch
 * it cleanly. Public static/poster assets route through `BUNNY_CDN_URL` when configured on
 * deployed hosts; streaming (`/api/yocinema/play`), downloads (`/api/download`), and external
 * third-party YoCinema streaming URLs NEVER rewrite through Bunny CDN.
 */
export function resolveMobileAssetUrl(rawUrl: string | null | undefined, request: Request): string {
  if (!rawUrl) return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;

  const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const origin = getMobileRequestOrigin(request);

  if (isCdnEligiblePath(normalizedPath)) {
    const cdnOrigin = getBunnyCdnOriginServer();
    if (cdnOrigin) {
      try {
        const originHost = new URL(origin).hostname.toLowerCase();
        const isLocalOrigin =
          originHost === "localhost" ||
          originHost === "127.0.0.1" ||
          originHost === "10.0.2.2" ||
          originHost === "0.0.0.0" ||
          originHost.endsWith(".local");
        if (!isLocalOrigin) {
          return `${cdnOrigin}${normalizedPath}`;
        }
      } catch {
        // fall through to direct origin
      }
    }
  }

  return `${origin}${normalizedPath}`;
}

let cachedMobileAuthKey: string | null = null;
let cachedMobileAuthClient: SupabaseClient<Database> | null = null;

type CachedMobileUser = {
  userId: string;
  email: string | null;
  expiresAtMs: number;
};

const MOBILE_AUTH_CACHE_TTL_MS = 30_000;
const MOBILE_AUTH_CACHE_MAX = 500;
const mobileAuthCache = new Map<string, CachedMobileUser>();

async function hashMobileTokenKey(token: string): Promise<string> {
  const cryptoMod = await import("node:crypto");
  return cryptoMod.createHash("sha256").update(token).digest("base64url");
}

function readMobileJwtAlg(token: string): string | null {
  try {
    const segment = token.split(".")[0];
    if (!segment) return null;
    const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as {
      alg?: unknown;
    };
    return typeof parsed.alg === "string" ? parsed.alg.toUpperCase() : null;
  } catch {
    return null;
  }
}

function readMobileJwtExpMs(token: string): number | null {
  try {
    const segment = token.split(".")[1];
    if (!segment) return null;
    const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof parsed.exp === "number" && Number.isFinite(parsed.exp) ? parsed.exp * 1000 : null;
  } catch {
    return null;
  }
}

export async function createServerAuthClient(): Promise<SupabaseClient<Database> | null> {
  const { resolveServerSupabaseConfig } = await import("@/lib/supabase-url.server");
  const { createDirectSupabaseFetch } = await import("@/lib/supabase-config");
  const config = resolveServerSupabaseConfig();
  if (!config.url || !config.publishableKey) return null;

  const key = `${config.url}|${config.publishableKey}`;
  if (cachedMobileAuthClient && cachedMobileAuthKey === key) {
    return cachedMobileAuthClient;
  }

  const { createClient } = await import("@supabase/supabase-js");
  cachedMobileAuthKey = key;
  cachedMobileAuthClient = createClient<Database>(config.url, config.publishableKey, {
    global: { fetch: createDirectSupabaseFetch(config.publishableKey) },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedMobileAuthClient;
}

export function invalidateMobileAuthCacheForUser(userId: string): void {
  for (const [key, entry] of mobileAuthCache.entries()) {
    if (entry.userId === userId) {
      mobileAuthCache.delete(key);
    }
  }
}

export async function invalidateMobileAuthCacheForToken(token: string): Promise<void> {
  if (!token) return;
  const key = await hashMobileTokenKey(token);
  mobileAuthCache.delete(key);
}

export function clearAllMobileAuthCaches(): void {
  mobileAuthCache.clear();
}

export async function resolveMobileBearerUser(request: Request): Promise<MobileAuthUser | null> {
  const authHeader = request.headers.get("authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token || token.split(".").length !== 3) return null;

  const tokenExpMs = readMobileJwtExpMs(token);
  if (tokenExpMs !== null && tokenExpMs <= Date.now()) {
    return null;
  }

  const sb = await createServerAuthClient();
  if (!sb) {
    const { verifyLocalToken } = await import("@/integrations/supabase/local-store.server");
    const claims = verifyLocalToken(token);
    if (!claims?.sub) return null;
    return { userId: claims.sub, email: claims.email ?? null, token };
  }

  const cacheKey = await hashMobileTokenKey(token);
  const nowMs = Date.now();
  const cached = mobileAuthCache.get(cacheKey);
  if (cached && nowMs < cached.expiresAtMs) {
    return { userId: cached.userId, email: cached.email, token };
  }
  if (cached) mobileAuthCache.delete(cacheKey);

  const storeVerified = (userId: string, email: string | null) => {
    const expMs = readMobileJwtExpMs(token);
    if (expMs !== null && expMs <= nowMs) return;
    const expiresAtMs = expMs
      ? Math.min(nowMs + MOBILE_AUTH_CACHE_TTL_MS, expMs - 1_000)
      : nowMs + MOBILE_AUTH_CACHE_TTL_MS;
    if (expiresAtMs <= nowMs + 1_000) return;
    if (mobileAuthCache.size >= MOBILE_AUTH_CACHE_MAX) {
      const oldest = mobileAuthCache.keys().next().value;
      if (oldest !== undefined) mobileAuthCache.delete(oldest);
    }
    mobileAuthCache.set(cacheKey, { userId, email, expiresAtMs });
  };

  const jwtAlg = readMobileJwtAlg(token);
  if (!jwtAlg || !jwtAlg.startsWith("HS")) {
    const claimsRes = await sb.auth.getClaims(token);
    if (!claimsRes.error && claimsRes.data?.claims?.sub) {
      const claimExp = claimsRes.data.claims.exp;
      if (typeof claimExp === "number" && claimExp * 1000 <= Date.now()) {
        return null;
      }
      const email =
        typeof claimsRes.data.claims.email === "string" ? claimsRes.data.claims.email : null;
      storeVerified(claimsRes.data.claims.sub, email);
      return { userId: claimsRes.data.claims.sub, email, token };
    }
  }

  const userRes = await sb.auth.getUser(token);
  if (userRes.error || !userRes.data?.user?.id) return null;
  const email = userRes.data.user.email ?? null;
  storeVerified(userRes.data.user.id, email);
  return {
    userId: userRes.data.user.id,
    email,
    token,
  };
}

/**
 * If the client sent an `X-Device-Id` header, verifies on the backend that the device
 * has not been remotely logged out or blocked by the user or an admin.
 */
export async function verifyMobileDeviceHeader(
  request: Request,
  userId: string,
): Promise<Response | null> {
  const deviceId = request.headers.get("x-device-id")?.trim();
  if (!deviceId) {
    return mobileJson(
      {
        error: "A registered device ID is required. Please sign in again.",
        code: "DEVICE_REQUIRED",
      },
      403,
      request,
    );
  }
  const { verifyActiveDeviceSessionServer } = await import("@/lib/devices.server");
  const check = await verifyActiveDeviceSessionServer({ userId, deviceId });
  if (check.valid) return null;
  return mobileJson(
    {
      error: check.message ?? "This device session was revoked. Please sign in again.",
      code:
        check.reason === "blocked"
          ? "DEVICE_BLOCKED"
          : check.reason === "unregistered"
            ? "DEVICE_UNREGISTERED"
            : "DEVICE_REVOKED",
    },
    403,
    request,
  );
}
