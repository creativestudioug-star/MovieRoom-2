// Centralized API & transport hardening:
// - Strict CORS origin allowlist (never wildcard on API/authenticated endpoints)
// - CSRF origin verification for cookie-authenticated mutations
// - Per-route HTTP method allowlist enforcement (405 Method Not Allowed + Allow header)
// - Security headers (CSP, HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy)
// - Request timeout wrapper (excluding long-lived media/download streams and cron jobs)
// - Standardized safe JSON error payloads

import { getPublicSiteOrigin, getServerEnv } from "./env.server";

export type ApiErrorCode =
  | "BAD_REQUEST"
  | "INVALID_JSON"
  | "PAYLOAD_TOO_LARGE"
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "CSRF_FORBIDDEN"
  | "NOT_FOUND"
  | "METHOD_NOT_ALLOWED"
  | "RATE_LIMITED"
  | "ACCOUNT_LOCKED"
  | "REQUEST_TIMEOUT"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL_ERROR";

function normalizeOrigin(raw: string | undefined | null): string | null {
  const trimmed = raw?.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "0.0.0.0" ||
    lower.endsWith(".localhost")
  );
}

function resolveRequestForwardedOrigin(request: Request): string | null {
  const forwardedHost = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim()
    ?.replace(/^https?:\/\//i, "");
  const hostHeader = request.headers.get("host")?.split(",")[0]?.trim();
  const rawHost = forwardedHost || hostHeader;
  if (!rawHost || !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(rawHost)) {
    return null;
  }
  const hostOnly = rawHost.split(":")[0] ?? rawHost;
  const rawProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const proto = isLocalHost(hostOnly)
    ? rawProto === "https"
      ? "https"
      : "http"
    : rawProto === "http"
      ? "http"
      : "https";
  const normalizedHost =
    (proto === "https" && (rawHost.endsWith(":443") || rawHost.endsWith(":80"))) ||
    (proto === "http" && rawHost.endsWith(":80"))
      ? hostOnly
      : rawHost;
  return normalizeOrigin(`${proto}://${normalizedHost}`);
}

/**
 * Resolves the explicit set of allowed CORS / CSRF origins for this deployment.
 * Supports `CORS_ALLOWED_ORIGINS` (comma-separated), `PUBLIC_SITE_URL`, the request's own origin,
 * and the reverse-proxied `X-Forwarded-Host` / `Host` origin so preview/staging hosts behind a proxy
 * remain valid same-origin targets without permitting cross-site origins.
 */
export function resolveAllowedOrigins(
  request?: Request,
  env: Record<string, string | undefined> = process.env,
): Set<string> {
  const allowed = new Set<string>();

  const configuredList = getServerEnv("CORS_ALLOWED_ORIGINS", env);
  if (configuredList) {
    for (const part of configuredList.split(",")) {
      const origin = normalizeOrigin(part);
      if (origin) allowed.add(origin);
    }
  }

  const publicSite = normalizeOrigin(getServerEnv("PUBLIC_SITE_URL", env));
  if (publicSite) allowed.add(publicSite);

  const vercelProd = normalizeOrigin(getServerEnv("VERCEL_PROJECT_PRODUCTION_URL", env));
  if (vercelProd) allowed.add(vercelProd);

  if (request) {
    try {
      const reqOrigin = normalizeOrigin(request.url);
      if (reqOrigin) allowed.add(reqOrigin);
      const forwardedOrigin = resolveRequestForwardedOrigin(request);
      if (forwardedOrigin) allowed.add(forwardedOrigin);
      const resolvedPublic = normalizeOrigin(getPublicSiteOrigin(request, env));
      if (resolvedPublic) allowed.add(resolvedPublic);
    } catch {
      // ignore malformed URL
    }
  }

  return allowed;
}

/**
 * Builds strict CORS response headers for REST endpoints.
 * Only sets `Access-Control-Allow-Origin` when the incoming `Origin` strictly matches the allowlist.
 */
export function buildStrictCorsHeaders(
  request?: Request,
  allowedMethods: readonly string[] = ["GET", "POST", "OPTIONS"],
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, content-type, x-device-id",
    "Access-Control-Allow-Methods": allowedMethods.join(", "),
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };

  const reqOrigin = request?.headers.get("origin")?.trim();
  if (!reqOrigin) return headers;

  const allowedOrigins = resolveAllowedOrigins(request, env);
  if (allowedOrigins.has(reqOrigin)) {
    headers["Access-Control-Allow-Origin"] = reqOrigin;
  }
  return headers;
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const CSRF_EXEMPT_PREFIXES = [
  "/api/public/marzpay/webhook",
  "/api/cron/",
  "/api/mobile/",
  "/api/preview/beat",
];

/**
 * Enforces CSRF protection for cookie-authenticated state-changing requests (e.g. TanStack Start
 * server functions or web API mutations using browser cookies).
 * Rejects cross-site browser requests whose Origin/Referer does not match the site's allowed origins.
 */
export function verifyCsrfOrigin(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): { ok: true } | { ok: false; reason: string } {
  const method = request.method.toUpperCase();
  if (!MUTATING_METHODS.has(method)) {
    return { ok: true };
  }

  const pathname = new URL(request.url).pathname;
  if (CSRF_EXEMPT_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return { ok: true };
  }

  // Pure Authorization Bearer requests without browser cookies are immune to ambient cookie CSRF
  const hasCookie = Boolean(request.headers.get("cookie")?.trim());
  const hasBearer = Boolean(request.headers.get("authorization")?.startsWith("Bearer "));
  if (!hasCookie && hasBearer) {
    return { ok: true };
  }
  if (!hasCookie) {
    return { ok: true };
  }

  // Modern browsers send Sec-Fetch-Site on all fetch/form requests
  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return { ok: false, reason: "Cross-site state-changing request rejected" };
  }

  const allowedOrigins = resolveAllowedOrigins(request, env);
  const originHeader = request.headers.get("origin")?.trim();
  if (originHeader) {
    if (originHeader === "null" || !allowedOrigins.has(originHeader)) {
      return { ok: false, reason: "Request origin is not allowed for cookie-authenticated mutations" };
    }
    return { ok: true };
  }

  const refererHeader = request.headers.get("referer")?.trim();
  if (refererHeader) {
    const refOrigin = normalizeOrigin(refererHeader);
    if (!refOrigin || !allowedOrigins.has(refOrigin)) {
      return { ok: false, reason: "Request referer origin is not allowed" };
    }
    return { ok: true };
  }

  // If browser sent cookies on a mutation with neither Origin nor Referer, reject unless same-origin Sec-Fetch-Site
  if (secFetchSite === "same-origin" || secFetchSite === "same-site" || secFetchSite === "none") {
    return { ok: true };
  }

  return { ok: false, reason: "Missing origin verification header on cookie-authenticated request" };
}

type RouteMethodRule = {
  match: (pathname: string) => boolean;
  methods: readonly string[];
};

const API_ROUTE_METHOD_RULES: readonly RouteMethodRule[] = [
  { match: (p) => p === "/api/auth", methods: ["POST", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/auth", methods: ["POST", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/account", methods: ["GET", "POST", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/payments", methods: ["POST", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/devices", methods: ["GET", "POST", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/referrals", methods: ["GET", "POST", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/catalog", methods: ["GET", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/sports", methods: ["GET", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/stream", methods: ["GET", "POST", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/download", methods: ["POST", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/preview-heartbeat", methods: ["POST", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/health", methods: ["GET", "OPTIONS"] },
  { match: (p) => p === "/api/mobile/app-update", methods: ["GET", "OPTIONS"] },
  { match: (p) => p === "/api/preview/beat", methods: ["POST"] },
  { match: (p) => p === "/api/public/marzpay/webhook", methods: ["GET", "HEAD", "POST"] },
  { match: (p) => p === "/api/cron/munowatch-sync", methods: ["POST"] },
  { match: (p) => p === "/api/cron/yocinema-sync", methods: ["POST"] },
  { match: (p) => p === "/api/cron/bunny-mirror", methods: ["POST", "GET"] },
  { match: (p) => p === "/api/cron/backblaze-mirror", methods: ["POST", "GET"] },
  { match: (p) => p === "/api/local-db", methods: ["POST"] },
  { match: (p) => p === "/api/download", methods: ["GET", "HEAD"] },
  { match: (p) => p === "/api/app/download", methods: ["GET", "HEAD"] },
  { match: (p) => p === "/api/munowatch/stats", methods: ["GET"] },
  { match: (p) => p === "/api/munowatch/channels", methods: ["GET"] },
  { match: (p) => p.startsWith("/api/munowatch/movie/"), methods: ["GET"] },
  { match: (p) => p.startsWith("/api/munowatch/series/"), methods: ["GET"] },
  { match: (p) => p === "/api/munowatch/play", methods: ["GET", "HEAD"] },
  { match: (p) => p === "/api/munowatch/download", methods: ["GET", "HEAD"] },
  { match: (p) => p === "/api/yocinema/play", methods: ["GET", "HEAD"] },
  { match: (p) => p === "/api/yocinema/download", methods: ["GET", "HEAD"] },
  { match: (p) => p === "/api/yocinema/image", methods: ["GET", "HEAD"] },
  { match: (p) => p === "/api/poster", methods: ["GET", "HEAD"] },
  { match: (p) => p === "/api/yocinema-axis/poster", methods: ["GET", "HEAD"] },
  { match: (p) => p === "/api/yocinema-axis/subtitle", methods: ["GET", "HEAD"] },
  { match: (p) => p === "/api/vitals", methods: ["POST", "OPTIONS"] },
  { match: (p) => p === "/api/movies/playback-failure", methods: ["POST", "OPTIONS"] },
  { match: (p) => /^\/api\/movies\/[^/]+\/playback$/.test(p), methods: ["GET", "OPTIONS"] },
  { match: (p) => p === "/api/maintenance/status", methods: ["GET", "OPTIONS"] },
  { match: (p) => p === "/api/maintenance/admin-session", methods: ["POST", "OPTIONS"] },
  { match: (p) => p === "/api/rivestream/play", methods: ["GET", "POST", "OPTIONS"] },
  { match: (p) => p === "/api/rivestream/config", methods: ["GET", "POST", "OPTIONS"] },
];

/**
 * Checks if the HTTP method is explicitly permitted for the matched API route.
 * Returns a standardized 405 Method Not Allowed Response with `Allow` header if disallowed.
 */
export function enforceAllowedHttpMethods(request: Request): Response | null {
  const method = request.method.toUpperCase();
  const pathname = new URL(request.url).pathname;

  // Reject dangerous/unsupported HTTP verbs globally
  if (method === "TRACE" || method === "TRACK" || method === "CONNECT") {
    return apiErrorResponse("HTTP method not allowed.", 405, "METHOD_NOT_ALLOWED", request, {
      Allow: "GET, HEAD, POST, OPTIONS",
    });
  }

  for (const rule of API_ROUTE_METHOD_RULES) {
    if (rule.match(pathname)) {
      if (!rule.methods.includes(method)) {
        return apiErrorResponse(
          `Method ${method} is not allowed on this endpoint.`,
          405,
          "METHOD_NOT_ALLOWED",
          request,
          { Allow: rule.methods.join(", ") },
        );
      }
      return null;
    }
  }
  return null;
}

const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// Parent media domains required by the Non-Translated, Nigerian & Sports media hosts
// (media-src, img-src, connect-src) — never hardcode individual CDN subdomains.
export const AXIS_CSP_MEDIA_SOURCES = [
  "https://*.yocinema.dpdns.org",
  "https://*.jeliostarrdev.qzz.io",
] as const;

// Narrow HTML CSP: omit `default-src` and `frame-src` so embedded players and dynamic
// media hosts (*.yocinema.dpdns.org, *.jeliostarrdev.qzz.io) are never blocked.
const HTML_CSP = "base-uri 'self'; object-src 'none'";

/**
 * Applies standard defense-in-depth HTTP security headers to every response.
 */
export function applySecurityHeaders(
  headers: Headers,
  request: Request,
  pathname: string,
): void {
  const isApi = pathname.startsWith("/api/") || pathname.startsWith("/_serverFn");
  const isHttps =
    request.url.startsWith("https://") ||
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https";

  if (!headers.has("X-Content-Type-Options")) {
    headers.set("X-Content-Type-Options", "nosniff");
  }
  if (!headers.has("Referrer-Policy")) {
    const isWatchPage = pathname === "/watch" || pathname.startsWith("/watch/");
    headers.set("Referrer-Policy", isWatchPage ? "no-referrer" : "strict-origin-when-cross-origin");
  }
  if (!headers.has("Permissions-Policy")) {
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  }
  if (!headers.has("X-Frame-Options")) {
    headers.set("X-Frame-Options", isApi ? "DENY" : "SAMEORIGIN");
  }
  if (!headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", isApi ? API_CSP : HTML_CSP);
  }
  if (!headers.has("Strict-Transport-Security")) {
    // Emit HSTS with 1-year max-age; browsers ignore over plain HTTP localhost and enforce over HTTPS
    headers.set(
      "Strict-Transport-Security",
      isHttps ? "max-age=31536000; includeSubDomains; preload" : "max-age=31536000; includeSubDomains",
    );
  }
}

const STREAM_OR_LONG_PATHS = [
  "/api/download",
  "/api/app/download",
  "/api/munowatch/play",
  "/api/munowatch/download",
  "/api/yocinema/play",
  "/api/yocinema/download",
  "/api/cron/",
];

/**
 * Determines the safe server-side request timeout (in ms) for a given path, or `null` for
 * long-lived video streams, file downloads, and background cron sync routes.
 */
export function resolveRequestTimeoutMs(pathname: string): number | null {
  if (STREAM_OR_LONG_PATHS.some((p) => pathname.startsWith(p))) {
    return null;
  }
  if (pathname === "/api/auth" || pathname === "/api/mobile/auth") {
    return 35_000;
  }
  if (pathname.startsWith("/api/") || pathname.startsWith("/_serverFn")) {
    return 35_000;
  }
  return 35_000;
}

/**
 * Races an async response promise against a non-blocking timer timeout, returning a clean
 * standardized 504 Gateway Timeout response if the handler exceeds its budget.
 */
export async function withRequestTimeout(
  work: () => Promise<Response>,
  timeoutMs: number | null,
  request: Request,
): Promise<Response> {
  if (!timeoutMs || timeoutMs <= 0) {
    return work();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<Response>((resolve) => {
    timer = setTimeout(() => {
      resolve(
        apiErrorResponse(
          "The request timed out. Please try again.",
          504,
          "REQUEST_TIMEOUT",
          request,
        ),
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([work(), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Produces a standardized, safe JSON error response without leaking internal stack traces or secrets.
 */
export function apiErrorResponse(
  message: string,
  status: number,
  code: ApiErrorCode,
  request?: Request,
  extraHeaders?: Record<string, string>,
  details?: Array<{ field: string; message: string }>,
): Response {
  const payload: Record<string, unknown> = {
    ok: false,
    error: message,
    code,
  };
  if (details && details.length > 0) {
    payload["details"] = details;
  }

  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store, no-cache, must-revalidate",
    "CDN-Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": API_CSP,
    ...(request ? buildStrictCorsHeaders(request) : {}),
    ...(extraHeaders ?? {}),
  });

  return new Response(JSON.stringify(payload), { status, headers });
}
