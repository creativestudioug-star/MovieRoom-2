// Server-only Movie Stream Maintenance Mode service:
// - Persistent database storage (public.app_settings with PostgreSQL auto-bootstrap + fallback persistence)
// - Short-lived server cache invalidated immediately on admin updates
// - Signed HttpOnly admin bypass cookie (HMAC-SHA256) + server-side Supabase RBAC verification
// - Route & server-function allowlists and standardized HTTP 503 Service Unavailable responses
// SECURITY: Never import this file into client/browser bundles.

import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import { getServerEnv } from "./env.server";
import { apiErrorResponse, buildStrictCorsHeaders } from "./http-security.server";
import { resolveServerSupabaseConfig } from "./supabase-url.server";

export const DEFAULT_MAINTENANCE_TITLE = "We’ll Be Back Soon!";
export const DEFAULT_MAINTENANCE_MESSAGE =
  "We’re currently performing scheduled maintenance to improve your streaming experience. We’ll be back shortly with an even better Movie Stream.";
export const DEFAULT_MAINTENANCE_STATUS_LABEL = "SYSTEM UNDER MAINTENANCE";
export const DEFAULT_MAINTENANCE_FRIENDLY_NOTE =
  "Thank you for your patience. Your entertainment experience is worth the wait.";
export const MAINTENANCE_LOGIN_BLOCKED_MESSAGE =
  "Movie Stream is currently undergoing scheduled maintenance. Regular user sign-in is temporarily disabled until maintenance is complete.";

export const ADMIN_BYPASS_COOKIE_NAME = "ms_admin_bypass";
const ADMIN_BYPASS_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const SETTINGS_CACHE_TTL_MS = 30_000; // 30s fast cache; immediately invalidated on save
const SETTINGS_FAILURE_BACKOFF_MS = 15_000; // avoid hammering an overloaded DB on timeout
const SETTINGS_DB_TIMEOUT_MS = 2_500;
const SETTINGS_WORKERS_DB_TIMEOUT_MS = 1_000;
const SETTINGS_EDGE_CACHE_TTL_SECONDS = 30;
const SETTINGS_EDGE_CACHE_URL = "https://moviestream.internal/cache/v1/maintenance-status";
const ADMIN_ROLE_CACHE_TTL_MS = 30_000; // 30s server-side role verification cache
const ADMIN_ROLE_TIMEOUT_MS = 2_500;

export const MAINTENANCE_SETUP_SQL = `
CREATE TABLE IF NOT EXISTS public.app_settings (
  id text PRIMARY KEY DEFAULT 'global' CHECK (id = 'global'),
  maintenance_enabled boolean NOT NULL DEFAULT false,
  maintenance_title text NOT NULL DEFAULT 'We’ll Be Back Soon!',
  maintenance_message text NOT NULL DEFAULT 'We’re currently performing scheduled maintenance to improve your streaming experience. We’ll be back shortly with an even better Movie Stream.',
  maintenance_announcement text NOT NULL DEFAULT '',
  maintenance_end_time timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL
);
INSERT INTO public.app_settings (id, maintenance_enabled, maintenance_title, maintenance_message, maintenance_announcement, maintenance_end_time)
VALUES ('global', false, 'We’ll Be Back Soon!', 'We’re currently performing scheduled maintenance to improve your streaming experience. We’ll be back shortly with an even better Movie Stream.', '', NULL)
ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.app_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.app_settings TO authenticated;
GRANT ALL ON TABLE public.app_settings TO service_role;
DROP POLICY IF EXISTS "Admins manage app settings" ON public.app_settings;
CREATE POLICY "Admins manage app settings"
  ON public.app_settings
  FOR ALL
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));
`;

export type PublicMaintenanceStatus = {
  maintenance_enabled: boolean;
  maintenance_title: string;
  maintenance_message: string;
  maintenance_announcement: string;
  maintenance_end_time: string | null;
  updated_at: string;
};

export type AdminMaintenanceSettings = PublicMaintenanceStatus & {
  updated_by: string | null;
  updated_by_email: string | null;
  storageBackend: "app_settings" | "fallback_log" | "local_store";
};

export type MaintenanceUpdateInput = {
  maintenance_enabled: boolean;
  maintenance_title: string;
  maintenance_message: string;
  maintenance_announcement?: string | null | undefined;
  maintenance_end_time?: string | null | undefined;
};

export class MaintenanceModeError extends Error {
  public readonly statusCode = 503;
  constructor(
    public readonly status: PublicMaintenanceStatus,
    message = "Movie Stream is currently undergoing scheduled maintenance. Please try again shortly.",
  ) {
    super(message);
    this.name = "MaintenanceModeError";
  }
}

type StoredMaintenanceRecord = AdminMaintenanceSettings;

const FALLBACK_LOG_TRIGGER = "app_settings_maintenance";

let cachedSettings: { value: StoredMaintenanceRecord; loadedAtMs: number; ttlMs?: number } | null = null;
let inFlightSettingsLoad: Promise<StoredMaintenanceRecord> | null = null;
let bootstrapAttempted = false;

function getWorkersEdgeCache(): Cache | null {
  try {
    if (typeof navigator === "undefined" || navigator.userAgent !== "Cloudflare-Workers") {
      return null;
    }
    const edgeCaches = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
    return edgeCaches?.default ?? null;
  } catch {
    return null;
  }
}

async function readMaintenanceFromEdgeCache(): Promise<StoredMaintenanceRecord | null> {
  const edgeCache = getWorkersEdgeCache();
  if (!edgeCache) return null;
  try {
    const hit = await edgeCache.match(new Request(SETTINGS_EDGE_CACHE_URL));
    if (!hit) return null;
    const raw = (await hit.json()) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return null;
    return normalizeMaintenanceRow(raw, "app_settings");
  } catch {
    return null;
  }
}

async function writeMaintenanceToEdgeCache(record: StoredMaintenanceRecord): Promise<void> {
  const edgeCache = getWorkersEdgeCache();
  if (!edgeCache) return;
  try {
    // Store ONLY non-PII public maintenance fields in edge cache (never admin IDs or emails)
    const publicPayload = toPublicMaintenanceStatus(record);
    await edgeCache.put(
      new Request(SETTINGS_EDGE_CACHE_URL),
      new Response(JSON.stringify(publicPayload), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${SETTINGS_EDGE_CACHE_TTL_SECONDS}`,
        },
      }),
    );
  } catch {
    // Non-fatal: fall back to in-memory cache
  }
}

function purgeMaintenanceEdgeCache(): void {
  const edgeCache = getWorkersEdgeCache();
  if (!edgeCache) return;
  void edgeCache.delete(new Request(SETTINGS_EDGE_CACHE_URL)).catch(() => {});
}

const adminRoleCache = new Map<string, { isAdmin: boolean; expiresAtMs: number }>();

async function withFastTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      work.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
    return res;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const globalMaint = globalThis as unknown as {
  __msAdminCookieFallbackSecret?: string;
};

function getAdminCookieSigningSecret(): string {
  const configured =
    getServerEnv("ADMIN_SESSION_SECRET") ||
    getServerEnv("SUPABASE_SERVICE_ROLE_KEY") ||
    getServerEnv("LOCAL_AUTH_SECRET");
  if (configured) {
    return crypto.createHash("sha256").update(`ms-admin-bypass:${configured}`).digest("hex");
  }
  if (!globalMaint.__msAdminCookieFallbackSecret) {
    globalMaint.__msAdminCookieFallbackSecret = crypto.randomBytes(32).toString("hex");
  }
  return globalMaint.__msAdminCookieFallbackSecret;
}

function defaultMaintenanceRecord(
  storageBackend: StoredMaintenanceRecord["storageBackend"] = "app_settings",
): StoredMaintenanceRecord {
  return {
    maintenance_enabled: false,
    maintenance_title: DEFAULT_MAINTENANCE_TITLE,
    maintenance_message: DEFAULT_MAINTENANCE_MESSAGE,
    maintenance_announcement: "",
    maintenance_end_time: null,
    updated_at: new Date().toISOString(),
    updated_by: null,
    updated_by_email: null,
    storageBackend,
  };
}

function isMissingTableError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const msg = (error.message ?? "").toLowerCase();
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("schema cache")
  );
}

export function sanitizeMaintenanceEndTime(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    throw new Error("Estimated return date/time must be a valid date and time.");
  }
  return new Date(parsedMs).toISOString();
}

export function normalizeMaintenanceRow(
  raw: Record<string, unknown> | null | undefined,
  storageBackend: StoredMaintenanceRecord["storageBackend"],
): StoredMaintenanceRecord {
  if (!raw) return defaultMaintenanceRecord(storageBackend);

  const title =
    typeof raw["maintenance_title"] === "string" && raw["maintenance_title"].trim()
      ? raw["maintenance_title"].trim().slice(0, 120)
      : DEFAULT_MAINTENANCE_TITLE;
  const message =
    typeof raw["maintenance_message"] === "string" && raw["maintenance_message"].trim()
      ? raw["maintenance_message"].trim().slice(0, 600)
      : DEFAULT_MAINTENANCE_MESSAGE;
  const announcement =
    typeof raw["maintenance_announcement"] === "string"
      ? raw["maintenance_announcement"].trim().slice(0, 400)
      : "";

  let endTime: string | null = null;
  if (typeof raw["maintenance_end_time"] === "string" && raw["maintenance_end_time"].trim()) {
    const ms = Date.parse(raw["maintenance_end_time"]);
    if (Number.isFinite(ms)) endTime = new Date(ms).toISOString();
  }

  const updatedAt =
    typeof raw["updated_at"] === "string" && Number.isFinite(Date.parse(raw["updated_at"]))
      ? new Date(Date.parse(raw["updated_at"])).toISOString()
      : new Date().toISOString();

  const updatedBy =
    typeof raw["updated_by"] === "string" && raw["updated_by"].trim()
      ? raw["updated_by"].trim()
      : null;

  const updatedByEmail =
    typeof raw["updated_by_email"] === "string" && raw["updated_by_email"].trim()
      ? raw["updated_by_email"].trim()
      : null;

  return {
    maintenance_enabled: raw["maintenance_enabled"] === true,
    maintenance_title: title,
    maintenance_message: message,
    maintenance_announcement: announcement,
    maintenance_end_time: endTime,
    updated_at: updatedAt,
    updated_by: updatedBy,
    updated_by_email: updatedByEmail,
    storageBackend,
  };
}

export function toPublicMaintenanceStatus(
  settings: PublicMaintenanceStatus | AdminMaintenanceSettings,
): PublicMaintenanceStatus {
  return {
    maintenance_enabled: Boolean(settings.maintenance_enabled),
    maintenance_title: settings.maintenance_title || DEFAULT_MAINTENANCE_TITLE,
    maintenance_message: settings.maintenance_message || DEFAULT_MAINTENANCE_MESSAGE,
    maintenance_announcement: settings.maintenance_announcement || "",
    maintenance_end_time: settings.maintenance_end_time ?? null,
    updated_at: settings.updated_at,
  };
}

export function invalidateMaintenanceSettingsCache(): void {
  cachedSettings = null;
  inFlightSettingsLoad = null;
  purgeMaintenanceEdgeCache();
}

export function invalidateAdminBypassRoleCache(userId?: string): void {
  if (userId) {
    adminRoleCache.delete(userId);
  } else {
    adminRoleCache.clear();
  }
}

async function tryAutoBootstrapAppSettingsTable(): Promise<boolean> {
  if (bootstrapAttempted) return false;
  bootstrapAttempted = true;
  if (!getResolvedDatabaseUrl()) return false;
  try {
    await executeDatabaseSql(MAINTENANCE_SETUP_SQL);
    return true;
  } catch {
    return false;
  }
}

function isUsingLocalFallbackStore(): boolean {
  const cfg = resolveServerSupabaseConfig();
  return !cfg.url || !cfg.serviceRoleKey;
}

async function loadMaintenanceFromDb(
  admin?: SupabaseClient<Database>,
  includeAdminEmail = true,
): Promise<StoredMaintenanceRecord> {
  const db = admin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;
  const localMode = !admin && isUsingLocalFallbackStore();

  // 1. Primary table: public.app_settings (singleton row id = 'global')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const primaryRes = await (db as any)
    .from("app_settings")
    .select(
      "id, maintenance_enabled, maintenance_title, maintenance_message, maintenance_announcement, maintenance_end_time, updated_at, updated_by",
    )
    .eq("id", "global")
    .maybeSingle();

  if (!primaryRes.error) {
    const backend = localMode ? "local_store" : "app_settings";
    const record = normalizeMaintenanceRow(
      (primaryRes.data ?? null) as Record<string, unknown> | null,
      backend,
    );
    if (includeAdminEmail && record.updated_by && !record.updated_by_email) {
      record.updated_by_email = await lookupAdminEmailSafe(db, record.updated_by);
    }
    return record;
  }

  // 2. Fallback persistent storage in Supabase if SQL migration has not yet been applied
  if (isMissingTableError(primaryRes.error)) {
    try {
      const fallbackRes = await db
        .from("munowatch_sync_logs")
        .select("stats_snapshot, started_at")
        .eq("trigger_type", FALLBACK_LOG_TRIGGER)
        .order("started_at", { ascending: false })
        .limit(1);

      if (!fallbackRes.error && fallbackRes.data && fallbackRes.data.length > 0) {
        const snapshot = fallbackRes.data[0]?.stats_snapshot as Record<string, unknown> | null;
        if (snapshot && typeof snapshot === "object") {
          return normalizeMaintenanceRow(snapshot, "fallback_log");
        }
      }
    } catch {
      // Fall through to safe default (disabled)
    }
  }

  return defaultMaintenanceRecord(localMode ? "local_store" : "app_settings");
}

async function lookupAdminEmailSafe(
  db: SupabaseClient<Database>,
  userId: string,
): Promise<string | null> {
  try {
    const profileRes = await db.from("profiles").select("email").eq("id", userId).maybeSingle();
    if (!profileRes.error && profileRes.data?.email) {
      return profileRes.data.email;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Fetches current Maintenance Mode settings from the database with a 3-second server cache.
 * Always fails open (maintenance_enabled = false) if the database is transiently unreachable
 * so transient outages never lock everyone out permanently.
 */
export async function getMaintenanceSettings(options?: {
  forceRefresh?: boolean;
  admin?: SupabaseClient<Database>;
  includeAdminEmail?: boolean;
}): Promise<AdminMaintenanceSettings> {
  const includeAdminEmail = options?.includeAdminEmail ?? true;
  const bypassCache =
    Boolean(options?.forceRefresh) ||
    Boolean(options?.admin) ||
    (typeof process !== "undefined" && Boolean(process.env["VITEST"]));

  const effectiveTtl = cachedSettings?.ttlMs ?? SETTINGS_CACHE_TTL_MS;
  if (!bypassCache && cachedSettings && Date.now() - cachedSettings.loadedAtMs < effectiveTtl) {
    return cachedSettings.value;
  }

  if (options?.admin || (typeof process !== "undefined" && Boolean(process.env["VITEST"]))) {
    try {
      const record = await loadMaintenanceFromDb(options?.admin, includeAdminEmail);
      if (!options?.admin) {
        cachedSettings = { value: record, loadedAtMs: Date.now(), ttlMs: SETTINGS_CACHE_TTL_MS };
      }
      return record;
    } catch {
      return cachedSettings?.value ?? defaultMaintenanceRecord();
    }
  }

  const isWorkersRuntime =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";

  // Fast Cloudflare PoP edge-cache check (<2ms across cold isolates) for non-admin middleware reads
  if (isWorkersRuntime && !bypassCache && !includeAdminEmail) {
    const edgeHit = await readMaintenanceFromEdgeCache();
    if (edgeHit) {
      cachedSettings = { value: edgeHit, loadedAtMs: Date.now(), ttlMs: SETTINGS_CACHE_TTL_MS };
      return edgeHit;
    }
  }

  if (!isWorkersRuntime && !options?.forceRefresh && inFlightSettingsLoad) {
    return inFlightSettingsLoad;
  }

  const dbTimeoutMs = isWorkersRuntime ? SETTINGS_WORKERS_DB_TIMEOUT_MS : SETTINGS_DB_TIMEOUT_MS;

  const loadPromise = (async (): Promise<StoredMaintenanceRecord> => {
    try {
      const raced = await withFastTimeout(
        loadMaintenanceFromDb(undefined, includeAdminEmail),
        dbTimeoutMs,
      );
      if (!raced.timedOut) {
        cachedSettings = { value: raced.value, loadedAtMs: Date.now(), ttlMs: SETTINGS_CACHE_TTL_MS };
        if (isWorkersRuntime) {
          await writeMaintenanceToEdgeCache(raced.value);
        }
        return raced.value;
      }
      const fallback = cachedSettings?.value ?? defaultMaintenanceRecord();
      cachedSettings = {
        value: fallback,
        loadedAtMs: Date.now(),
        ttlMs: SETTINGS_FAILURE_BACKOFF_MS,
      };
      return fallback;
    } catch {
      const fallback = cachedSettings?.value ?? defaultMaintenanceRecord();
      cachedSettings = {
        value: fallback,
        loadedAtMs: Date.now(),
        ttlMs: SETTINGS_FAILURE_BACKOFF_MS,
      };
      return fallback;
    } finally {
      if (!isWorkersRuntime && inFlightSettingsLoad === loadPromise) {
        inFlightSettingsLoad = null;
      }
    }
  })();

  if (!isWorkersRuntime && !options?.forceRefresh) {
    inFlightSettingsLoad = loadPromise;
  }
  return loadPromise;
}

/**
 * Validates and persists Maintenance Mode settings to the database and immediately invalidates caches.
 */
export async function updateMaintenanceSettings(
  input: MaintenanceUpdateInput,
  actor: { userId: string; email?: string | null },
  admin?: SupabaseClient<Database>,
): Promise<AdminMaintenanceSettings> {
  const cleanTitle = input.maintenance_title.trim().slice(0, 120) || DEFAULT_MAINTENANCE_TITLE;
  const cleanMessage = input.maintenance_message.trim().slice(0, 600) || DEFAULT_MAINTENANCE_MESSAGE;
  const cleanAnnouncement = (input.maintenance_announcement ?? "").trim().slice(0, 400);
  const cleanEndTime = sanitizeMaintenanceEndTime(input.maintenance_end_time);
  const nowIso = new Date().toISOString();

  const db = admin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;
  const localMode = !admin && isUsingLocalFallbackStore();

  const upsertPayload = {
    id: "global",
    maintenance_enabled: Boolean(input.maintenance_enabled),
    maintenance_title: cleanTitle,
    maintenance_message: cleanMessage,
    maintenance_announcement: cleanAnnouncement,
    maintenance_end_time: cleanEndTime,
    updated_at: nowIso,
    updated_by: actor.userId,
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let saveRes = await (db as any)
    .from("app_settings")
    .upsert(upsertPayload, { onConflict: "id" })
    .select(
      "id, maintenance_enabled, maintenance_title, maintenance_message, maintenance_announcement, maintenance_end_time, updated_at, updated_by",
    )
    .single();

  if (saveRes.error && isMissingTableError(saveRes.error) && !localMode) {
    const bootstrapped = await tryAutoBootstrapAppSettingsTable();
    if (bootstrapped) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      saveRes = await (db as any)
        .from("app_settings")
        .upsert(upsertPayload, { onConflict: "id" })
        .select(
          "id, maintenance_enabled, maintenance_title, maintenance_message, maintenance_announcement, maintenance_end_time, updated_at, updated_by",
        )
        .single();
    }
  }

  let saved: StoredMaintenanceRecord;
  if (!saveRes.error) {
    saved = normalizeMaintenanceRow(
      (saveRes.data ?? upsertPayload) as Record<string, unknown>,
      localMode ? "local_store" : "app_settings",
    );
    saved.updated_by_email = actor.email?.trim() || (await lookupAdminEmailSafe(db, actor.userId));
  } else if (isMissingTableError(saveRes.error)) {
    const fallbackSnapshot = {
      ...upsertPayload,
      updated_by_email: actor.email?.trim() || null,
    };
    const fallbackInsert = await db.from("munowatch_sync_logs").insert({
      started_at: nowIso,
      finished_at: nowIso,
      status: "success",
      trigger_type: FALLBACK_LOG_TRIGGER,
      movies_synced: 0,
      series_synced: 0,
      seasons_synced: 0,
      episodes_synced: 0,
      channels_synced: 0,
      newly_added: 0,
      new_titles: [],
      stats_snapshot: fallbackSnapshot,
      errors: [],
      last_error: null,
    });
    if (fallbackInsert.error) {
      throw new Error(
        "Unable to persist maintenance settings to database. Please run the maintenance SQL migration.",
      );
    }
    saved = normalizeMaintenanceRow(fallbackSnapshot, "fallback_log");
  } else {
    throw new Error(saveRes.error.message || "Failed to save maintenance settings.");
  }

  cachedSettings = { value: saved, loadedAtMs: Date.now() };
  purgeMaintenanceEdgeCache();
  try {
    const { invalidateCatalogCache } = await import("./cache.server");
    invalidateCatalogCache();
  } catch {
    // ignore
  }
  if (saved.maintenance_enabled) {
    await revokeAllNonAdminSessionsForMaintenance().catch(() => {});
  }
  return saved;
}

/**
 * Revokes all active non-admin sessions on the backend when Maintenance Mode is active,
 * preserving active administrator sessions.
 */
export async function revokeAllNonAdminSessionsForMaintenance(): Promise<{
  revokedCount: number;
  method: "local_store" | "postgres_sessions" | "cache_only";
}> {
  adminRoleCache.clear();
  try {
    const { clearAllAuthCaches } = await import("@/integrations/supabase/auth-middleware");
    clearAllAuthCaches();
  } catch {
    // ignore
  }
  try {
    const { clearAllMobileAuthCaches } = await import("./mobile-auth.server");
    clearAllMobileAuthCaches();
  } catch {
    // ignore
  }

  const cfg = resolveServerSupabaseConfig();
  if (!cfg.url || !cfg.publishableKey) {
    const { revokeNonAdminLocalSessions } = await import(
      "@/integrations/supabase/local-store.server"
    );
    const revokedCount = revokeNonAdminLocalSessions();
    return { revokedCount, method: "local_store" };
  }

  if (getResolvedDatabaseUrl()) {
    try {
      await executeDatabaseSql(`
        DELETE FROM auth.sessions
        WHERE user_id NOT IN (
          SELECT user_id FROM public.user_roles WHERE role = 'admin'
        );
      `);
      return { revokedCount: -1, method: "postgres_sessions" };
    } catch {
      // Fall through to cache-only revocation; middleware and AuthProvider still enforce immediate sign-out
    }
  }

  return { revokedCount: 0, method: "cache_only" };
}

// ---------------------------------------------------------------------------
// Signed HttpOnly Admin Bypass Cookie & Server-Side Admin Request Verification
// ---------------------------------------------------------------------------

function isSecureRequest(request: Request): boolean {
  if (request.url.startsWith("https://")) return true;
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return proto === "https";
}

function signAdminBypassToken(userId: string, expSec: number): string {
  const payload = `v1.${userId}.${expSec}`;
  const sig = crypto
    .createHmac("sha256", getAdminCookieSigningSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

export function createAdminBypassCookieHeader(userId: string, request: Request): string {
  const expSec = Math.floor(Date.now() / 1000) + ADMIN_BYPASS_TTL_SECONDS;
  const token = signAdminBypassToken(userId, expSec);
  const secure = isSecureRequest(request);
  const attrs = [
    `${ADMIN_BYPASS_COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${ADMIN_BYPASS_TTL_SECONDS}`,
    secure ? "SameSite=None; Secure; Partitioned" : "SameSite=Lax",
  ];
  return attrs.join("; ");
}

export function clearAdminBypassCookieHeader(request: Request): string {
  const secure = isSecureRequest(request);
  const attrs = [
    `${ADMIN_BYPASS_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    secure ? "SameSite=None; Secure; Partitioned" : "SameSite=Lax",
  ];
  return attrs.join("; ");
}

function readCookieValue(request: Request, cookieName: string): string | null {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name === cookieName) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

export function verifyAdminBypassCookie(request: Request, nowMs = Date.now()): string | null {
  const raw = readCookieValue(request, ADMIN_BYPASS_COOKIE_NAME);
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const [ver, userId, expStr, providedSig] = parts;
  if (ver !== "v1" || !userId || !expStr || !providedSig) return null;
  const expSec = Number.parseInt(expStr, 10);
  if (!Number.isFinite(expSec) || expSec * 1000 <= nowMs) return null;

  const expectedToken = signAdminBypassToken(userId, expSec);
  const expectedSig = expectedToken.split(".")[3] ?? "";
  try {
    const a = Buffer.from(providedSig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return userId;
  } catch {
    return null;
  }
}

export async function verifyUserHasAdminRole(userId: string): Promise<boolean> {
  const now = Date.now();
  const bypassCache = typeof process !== "undefined" && Boolean(process.env["VITEST"]);
  if (!bypassCache) {
    const cached = adminRoleCache.get(userId);
    if (cached && now < cached.expiresAtMs) {
      return cached.isAdmin;
    }
  }

  try {
    const cfg = resolveServerSupabaseConfig();
    if (!cfg.url || !cfg.serviceRoleKey) {
      const { executeLocalRpc } = await import("@/integrations/supabase/local-store.server");
      const localRes = executeLocalRpc("has_role", { _user_id: userId, _role: "admin" });
      const isAdmin = !localRes.error && localRes.data === true;
      adminRoleCache.set(userId, { isAdmin, expiresAtMs: now + ADMIN_ROLE_CACHE_TTL_MS });
      return isAdmin;
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const raced = await withFastTimeout(
      Promise.resolve(
        supabaseAdmin.rpc("has_role", {
          _user_id: userId,
          _role: "admin",
        }),
      ),
      ADMIN_ROLE_TIMEOUT_MS,
    );
    if (raced.timedOut) {
      return false;
    }
    const { data, error } = raced.value;
    const isAdmin = !error && data === true;
    adminRoleCache.set(userId, { isAdmin, expiresAtMs: now + ADMIN_ROLE_CACHE_TTL_MS });
    return isAdmin;
  } catch {
    return false;
  }
}

async function verifyBearerTokenToUserId(request: Request): Promise<string | null> {
  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token || token.split(".").length !== 3) return null;

  const cfg = resolveServerSupabaseConfig();
  if (!cfg.url || !cfg.publishableKey) {
    const { verifyLocalToken } = await import("@/integrations/supabase/local-store.server");
    const claims = verifyLocalToken(token);
    return claims?.sub ?? null;
  }

  try {
    const { resolveMobileBearerUser } = await import("./mobile-auth.server");
    const resolved = await resolveMobileBearerUser(request);
    return resolved?.userId ?? null;
  } catch {
    return null;
  }
}

/**
 * Verifies on the server whether the incoming HTTP request belongs to an authorized administrator.
 * Checks Authorization Bearer JWT first, then signed HttpOnly `ms_admin_bypass` cookie,
 * and always validates admin role via server-side `has_role(userId, 'admin')`.
 */
export async function isRequestFromVerifiedAdmin(request: Request): Promise<boolean> {
  const bearerUserId = await verifyBearerTokenToUserId(request);
  if (bearerUserId) {
    return verifyUserHasAdminRole(bearerUserId);
  }

  const cookieUserId = verifyAdminBypassCookie(request);
  if (cookieUserId) {
    return verifyUserHasAdminRole(cookieUserId);
  }

  return false;
}

// ---------------------------------------------------------------------------
// Maintenance Middleware Route & Server Function Allowlists + HTTP 503 Builder
// ---------------------------------------------------------------------------

const STATIC_ASSET_EXT_RE = /\.(?:css|js|mjs|map|svg|ico|png|jpe?g|webp|avif|gif|woff2?|ttf|eot|webmanifest)$/i;

const MAINTENANCE_EXEMPT_PREFIXES = [
  "/assets/",
  "/images/",
  "/@vite/",
  "/@fs/",
  "/@react-refresh",
  "/@id/",
  "/node_modules/",
  "/src/",
  "/maintenance",
  "/auth",
  "/forgot-password",
  "/reset-password",
  "/admin",
  "/api/auth",
  "/api/maintenance/",
  "/api/public/ad-blocker-config",
  "/api/public/marzpay/webhook",
  "/api/munowatch/play",
  "/api/yocinema/play",
  "/api/yocinema-axis/subtitle",
  "/_serverFn",
];

const MAINTENANCE_EXEMPT_EXACT = new Set(["/robots.txt", "/favicon.ico", "/favicon.svg"]);

export function isMaintenanceExemptPath(pathname: string): boolean {
  if (MAINTENANCE_EXEMPT_EXACT.has(pathname)) return true;
  if (STATIC_ASSET_EXT_RE.test(pathname)) return true;
  return MAINTENANCE_EXEMPT_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(prefix),
  );
}

const MAINTENANCE_EXEMPT_SERVER_FNS = new Set([
  "getPublicSupabaseRuntimeConfig",
  "getPublicMaintenanceStatusFn",
  "getPublicAdBlockerConfigFn",
  "verifyAdminSessionFn",
  "getAdminMaintenanceSettingsFn",
  "updateAdminMaintenanceSettingsFn",
  "getAdminAdBlockerConfigFn",
  "updateAdminAdBlockerConfigFn",
  "registerOrVerifyDeviceFn",
  "verifyDeviceSessionFn",
  "getAdminSecurityEventsFn",
  "unlockAdminAccountLockoutFn",
  "getAdminOverview",
]);

export function isMaintenanceExemptServerFn(name: string | undefined | null): boolean {
  if (!name) return false;
  return MAINTENANCE_EXEMPT_SERVER_FNS.has(name);
}

export function computeRetryAfterSeconds(endTimeIso: string | null | undefined, nowMs = Date.now()): number {
  if (endTimeIso) {
    const targetMs = Date.parse(endTimeIso);
    if (Number.isFinite(targetMs) && targetMs > nowMs) {
      const diffSec = Math.ceil((targetMs - nowMs) / 1000);
      return Math.max(60, Math.min(86_400, diffSec));
    }
  }
  return 300;
}

export function buildMaintenanceApi503Response(
  status: PublicMaintenanceStatus,
  request: Request,
): Response {
  const retryAfter = String(computeRetryAfterSeconds(status.maintenance_end_time));
  const payload = {
    ok: false,
    code: "SERVICE_UNAVAILABLE",
    maintenance: true,
    error: status.maintenance_message || DEFAULT_MAINTENANCE_MESSAGE,
    maintenance_status: toPublicMaintenanceStatus(status),
  };

  return new Response(JSON.stringify(payload), {
    status: 503,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Retry-After": retryAfter,
      "X-Maintenance-Mode": "active",
      "Cache-Control": "private, no-store, no-cache, must-revalidate",
      "CDN-Cache-Control": "no-store",
      Pragma: "no-cache",
      ...buildStrictCorsHeaders(request),
    },
  });
}

export function buildMaintenanceAuthBlockedResponse(
  status: PublicMaintenanceStatus,
  request: Request,
  extraHeaders?: Record<string, string>,
): Response {
  const retryAfter = String(computeRetryAfterSeconds(status.maintenance_end_time));
  const payload = {
    ok: false,
    code: "MAINTENANCE_MODE",
    maintenance: true,
    error: MAINTENANCE_LOGIN_BLOCKED_MESSAGE,
    maintenance_status: toPublicMaintenanceStatus(status),
  };

  return new Response(JSON.stringify(payload), {
    status: 503,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Retry-After": retryAfter,
      "X-Maintenance-Mode": "active",
      "Cache-Control": "private, no-store, no-cache, must-revalidate",
      "CDN-Cache-Control": "no-store",
      Pragma: "no-cache",
      "Set-Cookie": clearAdminBypassCookieHeader(request),
      ...buildStrictCorsHeaders(request, ["POST", "OPTIONS"]),
      ...(extraHeaders ?? {}),
    },
  });
}

export function buildMaintenanceFallbackHtmlResponse(
  status: PublicMaintenanceStatus,
  request: Request,
): Response {
  const retryAfter = String(computeRetryAfterSeconds(status.maintenance_end_time));
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const html = `<!doctype html>
<html lang="en" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${esc(status.maintenance_title)} — MovieStream</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090d;color:#f7f7f7;font-family:system-ui,-apple-system,sans-serif;padding:24px;text-align:center;">
  <main style="max-width:560px;padding:32px;border-radius:20px;border:1px solid rgba(255,255,255,0.1);background:#141418;">
    <p style="font-size:12px;letter-spacing:0.2em;color:#e50914;font-weight:700;margin:0 0 12px;">${DEFAULT_MAINTENANCE_STATUS_LABEL}</p>
    <h1 style="font-size:36px;margin:0 0 12px;">${esc(status.maintenance_title)}</h1>
    <p style="font-size:15px;line-height:1.6;color:#b4b4bd;margin:0 0 20px;">${esc(status.maintenance_message)}</p>
    ${status.maintenance_announcement ? `<p style="font-size:14px;padding:12px 16px;border-radius:12px;background:rgba(229,9,20,0.12);border:1px solid rgba(229,9,20,0.3);margin:0 0 20px;">${esc(status.maintenance_announcement)}</p>` : ""}
    <p style="font-size:13px;color:#8e8e98;margin:0 0 24px;">${DEFAULT_MAINTENANCE_FRIENDLY_NOTE}</p>
    <a href="/maintenance" style="display:inline-block;padding:10px 20px;border-radius:10px;background:#e50914;color:#fff;text-decoration:none;font-weight:600;">Refresh Status</a>
  </main>
</body>
</html>`;

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Retry-After": retryAfter,
    "X-Maintenance-Mode": "active",
    "Cache-Control": "private, no-store, no-cache, must-revalidate",
    "CDN-Cache-Control": "no-store",
    Pragma: "no-cache",
  });
  void request;
  return new Response(html, { status: 503, headers });
}

export function buildMaintenanceMethodError(request: Request): Response {
  return apiErrorResponse("Method not allowed.", 405, "METHOD_NOT_ALLOWED", request, {
    Allow: "GET, OPTIONS",
  });
}
