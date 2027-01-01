import "./lib/error-capture";

import { HIDE_ALL_PUBLIC_CATALOG } from "./lib/catalog";
import { isCdnEligiblePath } from "./lib/cdn";
import { hydrateCloudflareImagesBinding } from "./lib/cloudflare-images.server";
import {
  assertNoClientSecretLeak,
  ensureLocalEnvLoaded,
  getBunnyCdnOriginServer,
  hydrateRuntimeEnv,
  sanitizeServerError,
} from "./lib/env.server";
import { consumeLastCapturedError, isAbortError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import {
  apiErrorResponse,
  applySecurityHeaders,
  enforceAllowedHttpMethods,
  resolveRequestTimeoutMs,
  verifyCsrfOrigin,
  withRequestTimeout,
} from "./lib/http-security.server";
import {
  RateLimitExceededError,
  buildRateLimitedResponse,
  checkRateLimit,
  getClientIpAddress,
} from "./lib/rate-limit.server";
import {
  MaintenanceModeError,
  buildMaintenanceApi503Response,
  buildMaintenanceFallbackHtmlResponse,
  computeRetryAfterSeconds,
  getMaintenanceSettings,
  isMaintenanceExemptPath,
  isRequestFromVerifiedAdmin,
  toPublicMaintenanceStatus,
} from "./lib/maintenance.server";
import { logSecurityEvent } from "./lib/security-log.server";
import { HOME_CACHE_CONTROL, MOVIE_CACHE_CONTROL } from "./lib/movie-isr.server";

function isCloudflareWorkersRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

/**
 * Rewrites built CSS/JS/font asset URLs in the TanStack Start SSR manifest to the configured
 * Bunny.net Pull Zone origin while leaving dev-only, API, server-fn, and external URLs untouched.
 */
export function transformServerAssetUrl(
  url: string,
  kind: "script" | "stylesheet" | "css-url",
  cdnOrigin: string | null,
): { href: string; crossOrigin?: "anonymous" } {
  if (!cdnOrigin || !isCdnEligiblePath(url)) {
    return { href: url };
  }
  const href = `${cdnOrigin}${url.trim()}`;
  if (kind === "css-url") {
    return { href };
  }
  return { href, crossOrigin: "anonymous" };
}

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server").then(
      ({ createStartHandler, defaultStreamHandler }) => {
        const handler = createStartHandler({
          handler: defaultStreamHandler,
          transformAssets: {
            cache: false,
            createTransform: ({ warmup }) => {
              const cdnOrigin = warmup ? null : getBunnyCdnOriginServer();
              return ({ url, kind }) => transformServerAssetUrl(url, kind, cdnOrigin);
            },
          },
        });
        return {
          fetch: (request: Request) => handler(request),
        };
      },
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response, request: Request): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  const captured = consumeLastCapturedError();
  if (isAbortError(captured, request)) {
    return new Response(null, { status: 499 });
  }

  console.error("[SSR Error]", sanitizeServerError(captured ?? body));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

const PRIVATE_PATH_PREFIXES = [
  "/account",
  "/admin",
  "/checkout",
  "/watch",
  "/auth",
  "/forgot-password",
  "/reset-password",
  "/_serverFn",
  "/api/auth",
  "/api/mobile/auth",
  "/api/mobile/account",
  "/api/mobile/payments",
  "/api/mobile/stream",
  "/api/mobile/download",
  "/api/mobile/preview-heartbeat",
  "/api/mobile/health",
  "/api/app/download",
  "/api/preview/",
  "/api/download",
  "/api/yocinema/play",
  "/api/yocinema/download",
  "/api/munowatch/play",
  "/api/munowatch/download",
  "/api/public/marzpay/",
  "/api/cron/",
  "/api/revalidate",
  "/api/local-db",
  "/api/vitals",
  "/api/movies/",
  "/api/maintenance/",
  "/maintenance",
];

const PLAYBACK_RATE_LIMIT_EXEMPT_PREFIXES = [
  "/api/munowatch/play",
  "/api/munowatch/download",
  "/api/yocinema/play",
  "/api/yocinema/download",
  "/api/yocinema/image",
  "/api/yocinema-axis/poster",
  "/api/yocinema-axis/subtitle",
  "/api/poster",
  "/api/download",
  "/api/app/download",
  "/api/preview/beat",
  "/api/mobile/preview-heartbeat",
  "/api/mobile/stream",
  "/api/movies/",
  "/api/public/marzpay/webhook",
  "/api/cron/",
];

const PUBLIC_STATIC_EXT_RE = /\.(?:css|js|mjs|svg|ico|png|jpe?g|webp|avif|gif|woff2?|ttf|eot)$/i;

export function applyResponseCachePolicy(request: Request, response: Response): Response {
  const url = new URL(request.url);
  const path = url.pathname;
  const isPrivatePath = PRIVATE_PATH_PREFIXES.some((prefix) => path.startsWith(prefix));
  const headers = new Headers(response.headers);
  applySecurityHeaders(headers, request, path);

  // Always lock down private, auth, payment, account, and playback/download routes
  if (isPrivatePath || request.headers.has("authorization")) {
    const current = headers.get("cache-control") ?? "";
    const currentCdn = headers.get("cdn-cache-control") ?? "";
    if (!current.includes("no-store") || !currentCdn.includes("no-store")) {
      headers.set("Cache-Control", "private, no-store, no-cache, must-revalidate");
      headers.set("CDN-Cache-Control", "no-store");
      headers.set("Pragma", "no-cache");
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // Only add public cache headers to successful GET/HEAD responses without cookies
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    response.status !== 200 ||
    headers.has("set-cookie")
  ) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // Respect explicit Cache-Control headers already set by specialized API routes
  const existingCc = headers.get("cache-control");
  if (existingCc && existingCc !== "no-cache") {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (path.startsWith("/assets/")) {
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("CDN-Cache-Control", "public, max-age=31536000, immutable");
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Timing-Allow-Origin", "*");
  } else if (
    path.startsWith("/cdn-cgi/image/") ||
    path.startsWith("/images/") ||
    PUBLIC_STATIC_EXT_RE.test(path) ||
    path === "/robots.txt"
  ) {
    headers.set("Cache-Control", "public, max-age=604800, stale-while-revalidate=86400");
    headers.set("CDN-Cache-Control", "public, max-age=2592000, stale-while-revalidate=86400");
    if (path !== "/robots.txt") {
      headers.set("Access-Control-Allow-Origin", "*");
    }
  } else {
    const contentType = headers.get("content-type") ?? "";
    if (contentType.includes("text/html")) {
      const viteMode =
        typeof import.meta !== "undefined"
          ? (import.meta as { env?: { MODE?: string } }).env?.MODE
          : undefined;
      const effectiveHost =
        (request.headers.get("x-forwarded-host") || request.headers.get("host") || url.hostname)
          .split(",")[0]
          ?.split(":")[0]
          ?.trim()
          .toLowerCase() ?? "";
      const isDevServer =
        viteMode === "development" ||
        effectiveHost === "127.0.0.1" ||
        effectiveHost === "localhost";
      if (isDevServer) {
        headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
        headers.set("CDN-Cache-Control", "no-store");
      } else if (path === "/") {
        // Home page ISR fallback: 1h CDN cache, 24h stale-while-revalidate
        headers.set("Cache-Control", HOME_CACHE_CONTROL);
        headers.set("CDN-Cache-Control", HOME_CACHE_CONTROL);
      } else if (/^\/movie\/[^/]+\/?$/.test(path)) {
        // Movie detail page ISR fallback: 24h CDN cache, 7d stale-while-revalidate
        headers.set("Cache-Control", MOVIE_CACHE_CONTROL);
        headers.set("CDN-Cache-Control", MOVIE_CACHE_CONTROL);
      } else {
        // Other public catalog SSR HTML: revalidate immediately in browser, brief edge SWR cache
        headers.set("Cache-Control", "public, max-age=0, s-maxage=30, stale-while-revalidate=120");
        headers.set("CDN-Cache-Control", "public, max-age=30, stale-while-revalidate=120");
      }
    }
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isDevOrPreviewServerRequest(request: Request, url: URL): boolean {
  if (typeof process !== "undefined" && process.env["VITEST"]) {
    return false;
  }
  const viteMode =
    typeof import.meta !== "undefined"
      ? (import.meta as { env?: { MODE?: string } }).env?.MODE
      : undefined;
  if (viteMode === "development") return true;
  const host =
    (request.headers.get("x-forwarded-host") || request.headers.get("host") || url.hostname)
      .split(",")[0]
      ?.split(":")[0]
      ?.trim()
      .toLowerCase() ?? "";
  return host === "127.0.0.1" || host === "localhost" || host.endsWith(".run.app");
}

function withMaintenanceHtmlHeaders(
  response: Response,
  endTimeIso: string | null,
  statusCode: 200 | 503,
): Response {
  const headers = new Headers(response.headers);
  headers.set("Retry-After", String(computeRetryAfterSeconds(endTimeIso)));
  headers.set("X-Maintenance-Mode", "active");
  headers.set("Cache-Control", "private, no-store, no-cache, must-revalidate");
  headers.set("CDN-Cache-Control", "no-store");
  headers.set("Pragma", "no-cache");
  return new Response(response.body, {
    status: statusCode,
    statusText: statusCode === 503 ? "Service Unavailable" : "OK",
    headers,
  });
}

/**
 * Server-side Maintenance Mode enforcement gate.
 * - Returns `null` if maintenance is disabled, the path is exempt, or the request belongs to a verified admin.
 * - Returns HTTP 503 JSON for blocked `/api/*` requests.
 * - Renders `/maintenance` internally with `Retry-After` + `no-store` for blocked HTML routes
 *   (HTTP 503 in production, HTTP 200 in dev/preview & HEAD health probes so readiness checks stay healthy)
 *   so protected route loaders never execute and there are zero redirect loops.
 */
export async function enforceServerMaintenanceMiddleware(
  request: Request,
  renderMaintenancePage: (maintenanceReq: Request) => Promise<Response>,
): Promise<Response | null> {
  if (request.method === "OPTIONS") return null;

  const url = new URL(request.url);
  const pathname = url.pathname;

  // Fast-path exempt static assets, auth endpoints, maintenance status API, webhooks, and admin shell
  // BEFORE hitting the database so login and status checks never stall on maintenance queries.
  if (pathname !== "/maintenance" && isMaintenanceExemptPath(pathname)) {
    return null;
  }

  const settings = await getMaintenanceSettings({ includeAdminEmail: false });
  if (!settings.maintenance_enabled) return null;

  const publicStatus = toPublicMaintenanceStatus(settings);
  const htmlStatus: 200 | 503 = isDevOrPreviewServerRequest(request, url) ? 200 : 503;

  // Keep HEAD readiness probes on / and /maintenance healthy so reverse proxies never
  // mistake active Maintenance Mode for a dead or unstarted server.
  if (request.method === "HEAD" && (pathname === "/" || pathname === "/maintenance")) {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Retry-After": String(computeRetryAfterSeconds(publicStatus.maintenance_end_time)),
        "X-Maintenance-Mode": "active",
        "Cache-Control": "private, no-store, no-cache, must-revalidate",
        "CDN-Cache-Control": "no-store",
        Pragma: "no-cache",
      },
    });
  }

  // Explicit `/maintenance` visit: serve the Maintenance page with HTTP 503 in production
  // (HTTP 200 in dev/preview or when an authenticated admin previews `/maintenance?preview=1`).
  if (pathname === "/maintenance") {
    const isAdmin = await isRequestFromVerifiedAdmin(request);
    if (isAdmin) return null;
    try {
      const rendered = await renderMaintenancePage(request);
      return withMaintenanceHtmlHeaders(rendered, publicStatus.maintenance_end_time, htmlStatus);
    } catch {
      const fallback = buildMaintenanceFallbackHtmlResponse(publicStatus, request);
      return htmlStatus === 503
        ? fallback
        : withMaintenanceHtmlHeaders(fallback, publicStatus.maintenance_end_time, 200);
    }
  }

  // Always exempt static assets, auth endpoints, maintenance status API, webhooks, and admin shell
  if (isMaintenanceExemptPath(pathname)) {
    return null;
  }

  // Exempt verified administrators (server-side Bearer JWT or HMAC-signed HttpOnly admin cookie)
  const isAdmin = await isRequestFromVerifiedAdmin(request);
  if (isAdmin) return null;

  // Block all non-exempt API endpoints with standardized HTTP 503 JSON
  if (pathname.startsWith("/api/")) {
    return buildMaintenanceApi503Response(publicStatus, request);
  }

  // Block all normal application HTML routes (/, /movies, /series, /watch/*, /account, etc.)
  // by rendering /maintenance directly (zero protected data leaked, zero redirect loops).
  try {
    const forwardHeaders = new Headers();
    const accept = request.headers.get("accept");
    const acceptLang = request.headers.get("accept-language");
    const userAgent = request.headers.get("user-agent");
    if (accept) forwardHeaders.set("accept", accept);
    if (acceptLang) forwardHeaders.set("accept-language", acceptLang);
    if (userAgent) forwardHeaders.set("user-agent", userAgent);
    forwardHeaders.set("x-maintenance-rewrite", "1");

    const maintenanceReq = new Request(new URL("/maintenance", url.origin), {
      method: "GET",
      headers: forwardHeaders,
    });
    const rendered = await renderMaintenancePage(maintenanceReq);
    return withMaintenanceHtmlHeaders(rendered, publicStatus.maintenance_end_time, htmlStatus);
  } catch {
    const fallback = buildMaintenanceFallbackHtmlResponse(publicStatus, request);
    return htmlStatus === 503
      ? fallback
      : withMaintenanceHtmlHeaders(fallback, publicStatus.maintenance_end_time, 200);
  }
}

// Hosting compresses every response at the edge. Never compress a body (gzip, brotli,
// CompressionStream) or set content-encoding here or in a server route: the body gets encoded
// twice and renders garbled.
let runtimeEnvChecked = false;
let catalogSchedulersBootstrapped = false;

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    ensureLocalEnvLoaded();
    hydrateRuntimeEnv(env);
    hydrateCloudflareImagesBinding(env);
    if (!runtimeEnvChecked) {
      assertNoClientSecretLeak();
      runtimeEnvChecked = true;
    }
    if (!catalogSchedulersBootstrapped) {
      catalogSchedulersBootstrapped = true;
      const isWorkers = isCloudflareWorkersRuntime();
      const isDevMode =
        (typeof import.meta !== "undefined" &&
          (import.meta as { env?: { MODE?: string } }).env?.MODE === "development") ||
        (typeof process !== "undefined" && process.env["NODE_ENV"] === "development");
      const allowBootSync =
        !isWorkers &&
        (!isDevMode ||
          (typeof process !== "undefined" &&
            process.env["AUTO_BOOT_SYNC_IN_DEV"]?.trim().toLowerCase() === "true"));
      if (!HIDE_ALL_PUBLIC_CATALOG && allowBootSync) {
        const startSchedulers = () => {
          void Promise.all([
            import("./lib/munowatch-sync.server").then(({ ensureMunowatchScheduler }) =>
              ensureMunowatchScheduler(),
            ),
            import("./lib/yocinema-sync.server").then(({ ensureYocinemaScheduler }) =>
              ensureYocinemaScheduler(),
            ),
          ]).catch(() => {
            catalogSchedulersBootstrapped = false;
          });
        };
        if (typeof setTimeout === "function") {
          const t = setTimeout(startSchedulers, 15_000);
          if (typeof t === "object" && t && "unref" in t && typeof t.unref === "function") {
            t.unref();
          }
        } else {
          startSchedulers();
        }
      }
    }

    const pathname = new URL(request.url).pathname;

    // 1. Enforce strict HTTP method allowlists per API route
    const methodDenied = enforceAllowedHttpMethods(request);
    if (methodDenied) {
      return applyResponseCachePolicy(request, methodDenied);
    }

    // 2. Enforce CSRF origin verification on cookie-authenticated mutations
    const csrf = verifyCsrfOrigin(request);
    if (!csrf.ok) {
      logSecurityEvent({
        event: "api.csrf_blocked",
        severity: "high",
        request,
        statusCode: 403,
        reason: csrf.reason,
      });
      return applyResponseCachePolicy(
        request,
        apiErrorResponse(csrf.reason, 403, "CSRF_FORBIDDEN", request),
      );
    }

    // 3. Apply non-disruptive general API rate limit (playback, download, stream & image routes are exempt)
    if (
      pathname.startsWith("/api/") &&
      request.method !== "OPTIONS" &&
      !PLAYBACK_RATE_LIMIT_EXEMPT_PREFIXES.some((prefix) => pathname.startsWith(prefix))
    ) {
      const ip = getClientIpAddress(request);
      const KNOWN_API_PREFIXES = [
        "/api/auth",
        "/api/mobile/",
        "/api/admin/",
        "/api/movies/",
        "/api/munowatch",
        "/api/yocinema-axis/",
        "/api/public/",
        "/api/cron/",
        "/api/download",
        "/api/android-app",
        "/api/local-db",
        "/api/health",
      ];
      const bucketPath = KNOWN_API_PREFIXES.find((p) => pathname === p || pathname.startsWith(p)) ?? "__unknown__";
      const rl = await checkRateLimit("general_api", `${ip}:${bucketPath}`);
      if (!rl.allowed) {
        logSecurityEvent({
          event: "api.rate_limited",
          severity: "warn",
          request,
          statusCode: 429,
          reason: "general_api_limit_exceeded",
        });
        return applyResponseCachePolicy(request, buildRateLimitedResponse(rl));
      }
    }

    try {
      const handler = await getServerEntry();

      // 4. Enforce server-side Maintenance Mode before serving protected routes or streaming APIs
      const maintenanceBlocked = await enforceServerMaintenanceMiddleware(
        request,
        async (maintenanceReq) => handler.fetch(maintenanceReq, env, ctx),
      );
      if (maintenanceBlocked) {
        return applyResponseCachePolicy(request, maintenanceBlocked);
      }

      const timeoutMs = resolveRequestTimeoutMs(pathname);
      const response = await withRequestTimeout(
        async () => handler.fetch(request, env, ctx),
        timeoutMs,
        request,
      );
      const normalized = await normalizeCatastrophicSsrResponse(response, request);
      return applyResponseCachePolicy(request, normalized);
    } catch (error) {
      if (isAbortError(error, request)) {
        return new Response(null, { status: 499 });
      }
      if (error instanceof MaintenanceModeError) {
        return applyResponseCachePolicy(
          request,
          buildMaintenanceApi503Response(error.status, request),
        );
      }
      if (error instanceof RateLimitExceededError) {
        logSecurityEvent({
          event: "api.rate_limited",
          severity: "warn",
          request,
          statusCode: 429,
          reason: "server_fn_rate_limit_exceeded",
        });
        const res = new Response(
          JSON.stringify({
            ok: false,
            error: error.message,
            code: "RATE_LIMITED",
            retryAfterSeconds: error.retryAfterSeconds,
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "Retry-After": String(error.retryAfterSeconds),
              "X-RateLimit-Limit": String(error.limit),
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset": String(Math.ceil(error.resetAtMs / 1000)),
            },
          },
        );
        return applyResponseCachePolicy(request, res);
      }

      const safeMessage = sanitizeServerError(error, "Server request failed");
      console.error("[Server Error]", safeMessage);
      const isServerFn =
        request.headers.get("x-tsr-serverfn") === "true" || request.url.includes("/_serverFn");
      const isApi = pathname.startsWith("/api/");

      if (isApi) {
        return applyResponseCachePolicy(
          request,
          apiErrorResponse("Request failed. Please try again.", 500, "INTERNAL_ERROR", request),
        );
      }
      if (isServerFn) {
        const status = safeMessage.startsWith("Unauthorized")
          ? 401
          : safeMessage.startsWith("Forbidden") || safeMessage.startsWith("MFA_REQUIRED")
            ? 403
            : 500;
        const clientMessage = status === 500 ? "Request failed. Please try again." : safeMessage;
        return applyResponseCachePolicy(
          request,
          new Response(clientMessage, {
            status,
            headers: {
              "content-type": "text/plain; charset=utf-8",
            },
          }),
        );
      }
      return applyResponseCachePolicy(
        request,
        new Response(renderErrorPage(), {
          status: 500,
          headers: {
            "content-type": "text/html; charset=utf-8",
          },
        }),
      );
    }
  },
};
