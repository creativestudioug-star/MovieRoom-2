// Strictly admin-only server functions powering the Developer API Console (`/admin/api`).
// Every handler enforces requireSupabaseAuth + requireAdminAccess (RBAC + MFA when active).
// SECURITY: Never returns secret values, API keys, DB URLs, or arbitrary SSRF fetch targets.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  DEVELOPER_TESTABLE_ENDPOINTS,
  type DeveloperTestableEndpointId,
} from "./admin-api.catalog";
import {
  AXIS_NON_TRANSLATED_ENABLED,
  HIDE_ALL_PUBLIC_CATALOG,
  HIDE_MUNOWATCH_CATALOG,
  HIDE_YOCINEMA_CATALOG,
  MUNOWATCH_API_DISCONNECTED,
  YOCINEMA_API_DISCONNECTED,
} from "./catalog";

export type UpstreamHealthItem = {
  id: "munowatch_primary" | "softwatch_backup" | "axis_catalog" | "axis_stream";
  name: string;
  role: string;
  status: "online" | "degraded" | "offline" | "disabled";
  httpStatus: number | null;
  latencyMs: number | null;
  summary: string;
  checkedAt: string;
};

export type DeveloperApiOverview = {
  baseUrl: string;
  serverTime: string;
  flags: {
    publicCatalogVisible: boolean;
    munowatchConnected: boolean;
    softwatchBackupPrimary: boolean;
    munowatchHidden: boolean;
    legacyYocinemaDisconnected: boolean;
    legacyYocinemaHidden: boolean;
    axisNonTranslatedEnabled: boolean;
  };
  softwatchIndex: {
    movies: number;
    series: number;
    episodes: number;
    harvestedAt: string | null;
  };
  envPresence: Record<string, boolean>;
};

export type DeveloperEndpointProbeResult = {
  endpointId: DeveloperTestableEndpointId;
  path: string;
  status: number;
  ok: boolean;
  latencyMs: number;
  contentType: string;
  cacheControl: string | null;
  bodyPreview: string;
  truncated: boolean;
  checkedAt: string;
};

const MAX_PREVIEW_BYTES = 24_000;

const ProbeEndpointSchema = z
  .object({
    endpointId: z.enum([
      "mobile_health",
      "mobile_catalog_sample",
      "mobile_app_update",
      "maintenance_status",
      "munowatch_stats",
    ]),
  })
  .strict();

function resolveLocalInternalOrigin(request?: Request): string {
  const port =
    typeof process !== "undefined" && process.env?.["PORT"]
      ? Number.parseInt(process.env["PORT"], 10)
      : 3000;
  const safePort = Number.isFinite(port) && port > 0 && port < 65536 ? port : 3000;
  if (request) {
    try {
      const u = new URL(request.url);
      if (u.hostname === "127.0.0.1" || u.hostname === "localhost") {
        return u.origin;
      }
    } catch {
      // fall through
    }
  }
  return `http://127.0.0.1:${safePort}`;
}

export const getAdminDeveloperApiOverviewFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<DeveloperApiOverview> => {
    const [{ requireAdminAccess }, { getEnvPresenceSummary, getPublicSiteOrigin }, { getRequest }] =
      await Promise.all([
        import("./admin-auth.server"),
        import("./env.server"),
        import("@tanstack/react-start/server"),
      ]);
    await requireAdminAccess(context);

    let req: Request | undefined;
    try {
      req = getRequest();
    } catch {
      req = undefined;
    }

    const [{ isSoftwatchBackupPrimaryMode }, softwatchMeta] = await Promise.all([
      import("./munowatch.server"),
      import("./data/softwatch-catalog-index.json")
        .then((mod) => {
          const data = mod.default as {
            harvestedAt?: string;
            stats?: { movies?: number; series?: number; episodes?: number };
            movies?: unknown[];
            series?: unknown[];
          };
          return {
            movies: data.stats?.movies ?? (Array.isArray(data.movies) ? data.movies.length : 0),
            series: data.stats?.series ?? (Array.isArray(data.series) ? data.series.length : 0),
            episodes: data.stats?.episodes ?? 0,
            harvestedAt: typeof data.harvestedAt === "string" ? data.harvestedAt : null,
          };
        })
        .catch(() => ({ movies: 0, series: 0, episodes: 0, harvestedAt: null })),
    ]);

    const rawPresence = getEnvPresenceSummary();
    const envPresence: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(rawPresence)) {
      envPresence[k] = Boolean(v);
    }

    return {
      baseUrl: getPublicSiteOrigin(req),
      serverTime: new Date().toISOString(),
      flags: {
        publicCatalogVisible: !HIDE_ALL_PUBLIC_CATALOG,
        munowatchConnected: !MUNOWATCH_API_DISCONNECTED,
        softwatchBackupPrimary: isSoftwatchBackupPrimaryMode(),
        munowatchHidden: HIDE_MUNOWATCH_CATALOG,
        legacyYocinemaDisconnected: YOCINEMA_API_DISCONNECTED,
        legacyYocinemaHidden: HIDE_YOCINEMA_CATALOG,
        axisNonTranslatedEnabled: AXIS_NON_TRANSLATED_ENABLED,
      },
      softwatchIndex: softwatchMeta,
      envPresence,
    };
  });

export const probeAdminDeveloperEndpointFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => ProbeEndpointSchema.parse(data))
  .handler(async ({ context, data }): Promise<DeveloperEndpointProbeResult> => {
    const [
      { requireAdminAccess, logAdminAction },
      { redactSecretsFromText },
      { getRequest },
    ] = await Promise.all([
      import("./admin-auth.server"),
      import("./env.server"),
      import("@tanstack/react-start/server"),
    ]);
    const actor = await requireAdminAccess(context);

    const spec = DEVELOPER_TESTABLE_ENDPOINTS.find((e) => e.id === data.endpointId);
    if (!spec) {
      throw new Error("Unsupported endpoint ID.");
    }

    let req: Request | undefined;
    try {
      req = getRequest();
    } catch {
      req = undefined;
    }

    const internalOrigin = resolveLocalInternalOrigin(req);
    const targetUrl = `${internalOrigin}${spec.path}`;
    const startedAt = Date.now();

    let status = 0;
    let ok = false;
    let contentType = "text/plain";
    let cacheControl: string | null = null;
    let rawBody = "";

    try {
      const res = await fetch(targetUrl, {
        method: "GET",
        headers: {
          Accept: "application/json, text/plain;q=0.8",
        },
        signal: AbortSignal.timeout(8_000),
      });
      status = res.status;
      ok = res.ok;
      contentType = res.headers.get("content-type") ?? "application/octet-stream";
      cacheControl = res.headers.get("cache-control");
      rawBody = await res.text();
    } catch (err) {
      rawBody = JSON.stringify({
        error: err instanceof Error ? err.message : "Failed to reach internal endpoint.",
      });
    }

    const latencyMs = Date.now() - startedAt;
    const redacted = redactSecretsFromText(rawBody);
    let formatted = redacted;
    if (contentType.includes("json")) {
      try {
        formatted = JSON.stringify(JSON.parse(redacted), null, 2);
      } catch {
        formatted = redacted;
      }
    }

    const truncated = formatted.length > MAX_PREVIEW_BYTES;
    const bodyPreview = truncated
      ? `${formatted.slice(0, MAX_PREVIEW_BYTES)}\n\n… (truncated)`
      : formatted;

    void logAdminAction({
      actor,
      action: "developer_api.probe_endpoint",
      targetType: "api_endpoint",
      targetId: spec.id,
      metadata: { path: spec.path, status, latencyMs },
    });

    return {
      endpointId: spec.id,
      path: spec.path,
      status,
      ok,
      latencyMs,
      contentType,
      cacheControl,
      bodyPreview,
      truncated,
      checkedAt: new Date().toISOString(),
    };
  });

export const checkAdminUpstreamStatusFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<UpstreamHealthItem[]> => {
    const [{ requireAdminAccess, logAdminAction }, { getServerEnv }] = await Promise.all([
      import("./admin-auth.server"),
      import("./env.server"),
    ]);
    const actor = await requireAdminAccess(context);
    const checkedAt = new Date().toISOString();

    const checkMunowatchPrimary = async (): Promise<UpstreamHealthItem> => {
      if (MUNOWATCH_API_DISCONNECTED) {
        return {
          id: "munowatch_primary",
          name: "Munowatch Primary",
          role: "Translated movies & series",
          status: "disabled",
          httpStatus: null,
          latencyMs: null,
          summary: "Disconnected by configuration.",
          checkedAt,
        };
      }
      const base = (getServerEnv("MUNOWATCH_API_BASE_URL") || "https://mumowatch.ai.studio").replace(/\/+$/, "");
      const key = getServerEnv("MUNOWATCH_API_KEY") || "";
      const t0 = Date.now();
      try {
        const res = await fetch(`${base}/dashboard`, {
          method: "GET",
          headers: key ? { "X-API-Key": key, Authorization: `Bearer ${key}` } : {},
          signal: AbortSignal.timeout(5_000),
        });
        const latencyMs = Date.now() - t0;
        const ct = res.headers.get("content-type") ?? "";
        if (res.ok && ct.includes("json")) {
          return {
            id: "munowatch_primary",
            name: "Munowatch Primary",
            role: "Translated movies & series",
            status: "online",
            httpStatus: res.status,
            latencyMs,
            summary: "Healthy JSON response on /dashboard.",
            checkedAt,
          };
        }
        return {
          id: "munowatch_primary",
          name: "Munowatch Primary",
          role: "Translated movies & series",
          status: "offline",
          httpStatus: res.status,
          latencyMs,
          summary: `Returning HTTP ${res.status}${ct.includes("html") ? " HTML" : ""} on /dashboard — backup active.`,
          checkedAt,
        };
      } catch {
        return {
          id: "munowatch_primary",
          name: "Munowatch Primary",
          role: "Translated movies & series",
          status: "offline",
          httpStatus: null,
          latencyMs: Date.now() - t0,
          summary: "Unreachable or timed out — SoftWatch backup serving traffic.",
          checkedAt,
        };
      }
    };

    const checkSoftwatchBackup = async (): Promise<UpstreamHealthItem> => {
      const t0 = Date.now();
      try {
        const res = await fetch("https://softwatch.ai.studio/dashboard", {
          method: "GET",
          headers: { "User-Agent": "MovieStream/1.0" },
          signal: AbortSignal.timeout(5_000),
        });
        const latencyMs = Date.now() - t0;
        return {
          id: "softwatch_backup",
          name: "SoftWatch Backup",
          role: "Active translated catalog & MP4 streams",
          status: res.ok ? "online" : "degraded",
          httpStatus: res.status,
          latencyMs,
          summary: res.ok
            ? "Online and serving catalog metadata & MP4 streams."
            : `Returned HTTP ${res.status} on /dashboard.`,
          checkedAt,
        };
      } catch {
        return {
          id: "softwatch_backup",
          name: "SoftWatch Backup",
          role: "Active translated catalog & MP4 streams",
          status: "offline",
          httpStatus: null,
          latencyMs: Date.now() - t0,
          summary: "Unreachable or timed out.",
          checkedAt,
        };
      }
    };

    const checkAxisCatalog = async (): Promise<UpstreamHealthItem> => {
      if (!AXIS_NON_TRANSLATED_ENABLED) {
        return {
          id: "axis_catalog",
          name: "YoCinema Axis Catalog",
          role: "Original-language, Nollywood & Sports",
          status: "disabled",
          httpStatus: null,
          latencyMs: null,
          summary: "Disabled by configuration.",
          checkedAt,
        };
      }
      const key = (
        getServerEnv("YOCINEMA_SPORTS_API_KEY") ||
        getServerEnv("YOCINEMA_AXIS_API_KEY") ||
        getServerEnv("YOCINEMA_API_KEY") ||
        ""
      )
        .replace(/^copy\s+/i, "")
        .trim();
      if (!key) {
        return {
          id: "axis_catalog",
          name: "YoCinema Axis Catalog",
          role: "Original-language, Nollywood & Sports",
          status: "offline",
          httpStatus: null,
          latencyMs: null,
          summary: "API key not configured in server secrets.",
          checkedAt,
        };
      }
      const t0 = Date.now();
      try {
        const res = await fetch("https://axis.yocinema.dpdns.org/api/home", {
          method: "GET",
          headers: { "X-API-Key": key },
          signal: AbortSignal.timeout(5_000),
        });
        const latencyMs = Date.now() - t0;
        return {
          id: "axis_catalog",
          name: "YoCinema Axis Catalog",
          role: "Original-language, Nollywood & Sports",
          status: res.ok ? "online" : res.status === 429 ? "degraded" : "offline",
          httpStatus: res.status,
          latencyMs,
          summary: res.ok
            ? "Catalog listings and live sports authenticated."
            : `Returned HTTP ${res.status} on /api/home.`,
          checkedAt,
        };
      } catch {
        return {
          id: "axis_catalog",
          name: "YoCinema Axis Catalog",
          role: "Original-language, Nollywood & Sports",
          status: "offline",
          httpStatus: null,
          latencyMs: Date.now() - t0,
          summary: "Unreachable or timed out.",
          checkedAt,
        };
      }
    };

    const checkAxisStream = async (): Promise<UpstreamHealthItem> => {
      if (!AXIS_NON_TRANSLATED_ENABLED) {
        return {
          id: "axis_stream",
          name: "YoCinema Axis Streams",
          role: "Movie & TV playback resolver",
          status: "disabled",
          httpStatus: null,
          latencyMs: null,
          summary: "Disabled by configuration.",
          checkedAt,
        };
      }
      const key = (
        getServerEnv("YOCINEMA_SPORTS_API_KEY") ||
        getServerEnv("YOCINEMA_AXIS_API_KEY") ||
        getServerEnv("YOCINEMA_API_KEY") ||
        ""
      )
        .replace(/^copy\s+/i, "")
        .trim();
      if (!key) {
        return {
          id: "axis_stream",
          name: "YoCinema Axis Streams",
          role: "Movie & TV playback resolver",
          status: "offline",
          httpStatus: null,
          latencyMs: null,
          summary: "API key not configured in server secrets.",
          checkedAt,
        };
      }
      const t0 = Date.now();
      try {
        const res = await fetch("https://axis.yocinema.dpdns.org/api/movie/oppenheimer-Akh5Nrwl7o", {
          method: "GET",
          headers: { "X-API-Key": key },
          signal: AbortSignal.timeout(5_000),
        });
        const latencyMs = Date.now() - t0;
        const body = (await res.json().catch(() => null)) as { error?: string; qualities?: unknown[] } | null;
        if (res.ok && Array.isArray(body?.qualities) && body.qualities.length > 0) {
          return {
            id: "axis_stream",
            name: "YoCinema Axis Streams",
            role: "Movie & TV playback resolver",
            status: "online",
            httpStatus: res.status,
            latencyMs,
            summary: `Stream resolver healthy (${body.qualities.length} qualities).`,
            checkedAt,
          };
        }
        return {
          id: "axis_stream",
          name: "YoCinema Axis Streams",
          role: "Movie & TV playback resolver",
          status: res.status === 404 || res.status === 403 || res.status >= 500 ? "offline" : "degraded",
          httpStatus: res.status,
          latencyMs,
          summary: body?.error
            ? `Provider returned HTTP ${res.status}: ${body.error}`
            : `Provider returned HTTP ${res.status} with no playable qualities.`,
          checkedAt,
        };
      } catch {
        return {
          id: "axis_stream",
          name: "YoCinema Axis Streams",
          role: "Movie & TV playback resolver",
          status: "offline",
          httpStatus: null,
          latencyMs: Date.now() - t0,
          summary: "Unreachable or timed out.",
          checkedAt,
        };
      }
    };

    const results = await Promise.all([
      checkMunowatchPrimary(),
      checkSoftwatchBackup(),
      checkAxisCatalog(),
      checkAxisStream(),
    ]);

    void logAdminAction({
      actor,
      action: "developer_api.upstream_health_check",
      targetType: "upstream_providers",
      targetId: "all",
      metadata: {
        statuses: Object.fromEntries(results.map((r) => [r.id, r.status])),
      },
    });

    return results;
  });
