// Server-only WhatsApp Welcome Message service powered by Reawap API v1 (https://reawap.com/docs).
//
// Responsibilities:
// 1. Persists admin-configurable welcome message settings (`enabled`, `message`, `baseUrl`)
//    in PostgreSQL (`public.whatsapp_welcome_settings` with auto-bootstrap + fallback persistence).
// 2. Keeps `REAWAP_API_KEY` strictly on the server via `process.env` (never exposed to browsers or logs).
// 3. Enforces public HTTPS SSRF protection on the Reawap base URL (default: https://reawap.com/api/v1).
// 4. Sends welcome WhatsApp messages via `POST {baseUrl}/messages` with `{ to, text }` on new account
//    creation with bounded timeouts so account signup is never blocked or broken by upstream issues.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import { getServerEnv, sanitizeServerError } from "./env.server";
import { normaliseUgPhone } from "./subscription-rules";

export const DEFAULT_REAWAP_API_BASE_URL = "https://reawap.com/api/v1" as const;
const ALLOWED_REAWAP_HOSTS = new Set(["reawap.com", "api.reawap.com", "www.reawap.com"]);
export const DEFAULT_WHATSAPP_WELCOME_MESSAGE =
  "Welcome to MovieStream! Do you need any help?" as const;

const SETTINGS_CACHE_TTL_MS = 30_000;
const FALLBACK_LOG_TRIGGER = "app_settings_whatsapp_welcome";
const SIGNUP_SEND_TIMEOUT_MS = 4_500;
const TEST_SEND_TIMEOUT_MS = 8_000;
const MAX_MESSAGE_LENGTH = 1_500;

export const WHATSAPP_WELCOME_SETUP_SQL = `
CREATE TABLE IF NOT EXISTS public.whatsapp_welcome_settings (
  id text PRIMARY KEY DEFAULT 'global' CHECK (id = 'global'),
  enabled boolean NOT NULL DEFAULT true,
  welcome_message text NOT NULL DEFAULT 'Welcome to MovieStream! Do you need any help?',
  api_base_url text NOT NULL DEFAULT 'https://reawap.com/api/v1',
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL
);
INSERT INTO public.whatsapp_welcome_settings (id, enabled, welcome_message, api_base_url)
VALUES ('global', true, 'Welcome to MovieStream! Do you need any help?', 'https://reawap.com/api/v1')
ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.whatsapp_welcome_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_welcome_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.whatsapp_welcome_settings TO authenticated;
GRANT ALL ON TABLE public.whatsapp_welcome_settings TO service_role;
DROP POLICY IF EXISTS "Admins manage whatsapp welcome settings" ON public.whatsapp_welcome_settings;
CREATE POLICY "Admins manage whatsapp welcome settings"
  ON public.whatsapp_welcome_settings
  FOR ALL
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role))
  WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));
NOTIFY pgrst, 'reload schema';
`;

export type WhatsAppWelcomeSettings = {
  enabled: boolean;
  welcomeMessage: string;
  apiBaseUrl: string;
  apiKeyConfigured: boolean;
  updatedAt: string;
  updatedBy: string | null;
  storageBackend: "whatsapp_welcome_settings" | "fallback_log" | "default";
};

export type ReawapSendResult =
  | {
      ok: true;
      messageId: string | null;
      status: string;
      httpStatus: number;
      to: string;
      latencyMs: number;
    }
  | {
      ok: false;
      code:
        | "DISABLED"
        | "NOT_CONFIGURED"
        | "INVALID_PHONE"
        | "INVALID_MESSAGE"
        | "INVALID_BASE_URL"
        | "UNAUTHORIZED"
        | "NUMBER_OFFLINE"
        | "NOT_ON_WHATSAPP"
        | "RATE_LIMITED"
        | "TIMEOUT"
        | "UPSTREAM_ERROR";
      error: string;
      httpStatus: number;
      latencyMs: number;
    };

let cachedSettings: { value: WhatsAppWelcomeSettings; expiresAt: number } | null = null;
let bootstrapAttemptedAt = 0;
let bootstrapSucceeded = false;
const BOOTSTRAP_RETRY_COOLDOWN_MS = 30_000;
const recentlySentUserIds = new Set<string>();

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    h === "localhost" ||
    h === "0.0.0.0" ||
    h === "::1" ||
    h === "::" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) {
    return true;
  }
  return false;
}

/**
 * Validates that a Reawap API base URL is a public HTTPS URL with no credentials or query strings.
 */
export function validateReawapBaseUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.length > 255) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.search || parsed.hash) return null;
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname || !ALLOWED_REAWAP_HOSTS.has(hostname)) return null;
    if (isPrivateOrLocalHostname(hostname)) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

export function resolveEffectiveReawapBaseUrl(configured?: string | null): string {
  return (
    validateReawapBaseUrl(configured) ??
    validateReawapBaseUrl(getServerEnv("REAWAP_API_BASE_URL")) ??
    DEFAULT_REAWAP_API_BASE_URL
  );
}

export function getReawapApiKey(): string | null {
  return getServerEnv("REAWAP_API_KEY") ?? null;
}

/**
 * Normalizes a recipient phone number into E.164 format (e.g. "+256772123456").
 * Accepts Ugandan local/international formats as well as standard E.164 numbers.
 */
export function normalizeWhatsAppRecipient(rawPhone: string | null | undefined): string | null {
  if (typeof rawPhone !== "string") return null;
  const trimmed = rawPhone.trim();
  if (!trimmed) return null;

  const ug = normaliseUgPhone(trimmed);
  if (ug) return ug;

  const compact = trimmed.replace(/[\s\-()]/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(compact)) {
    return compact;
  }
  if (/^[1-9]\d{8,14}$/.test(compact)) {
    return `+${compact}`;
  }
  return null;
}

/**
 * Renders the admin-configured welcome template.
 * Supports optional `{name}` and `{first_name}` placeholders without requiring them.
 */
export function renderWhatsAppWelcomeMessage(
  template: string | null | undefined,
  params?: { fullName?: string | null },
): string {
  const base = (template ?? "").trim() || DEFAULT_WHATSAPP_WELCOME_MESSAGE;
  const cleanFullName = (params?.fullName ?? "").replace(/[\r\n\t]+/g, " ").trim();
  const firstName = cleanFullName ? cleanFullName.split(/\s+/)[0] ?? "" : "";

  const rendered = base
    .replace(/\{\{\s*name\s*\}\}|\{\s*name\s*\}/gi, cleanFullName || "there")
    .replace(/\{\{\s*first_name\s*\}\}|\{\s*first_name\s*\}/gi, firstName || "there")
    .trim();

  return rendered.slice(0, MAX_MESSAGE_LENGTH) || DEFAULT_WHATSAPP_WELCOME_MESSAGE;
}

function isMissingTableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const msg = typeof e.message === "string" ? e.message.toLowerCase() : "";
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table") ||
    msg.includes("schema cache")
  );
}

function normalizeSettingsRecord(
  row: Record<string, unknown> | null,
  storageBackend: WhatsAppWelcomeSettings["storageBackend"],
): WhatsAppWelcomeSettings {
  const enabled = typeof row?.["enabled"] === "boolean" ? row["enabled"] : true;
  const rawMessage =
    typeof row?.["welcome_message"] === "string"
      ? row["welcome_message"].trim()
      : typeof row?.["welcomeMessage"] === "string"
        ? row["welcomeMessage"].trim()
        : "";
  const rawBaseUrl =
    typeof row?.["api_base_url"] === "string"
      ? row["api_base_url"]
      : typeof row?.["apiBaseUrl"] === "string"
        ? row["apiBaseUrl"]
        : null;
  const updatedAt =
    typeof row?.["updated_at"] === "string"
      ? row["updated_at"]
      : typeof row?.["updatedAt"] === "string"
        ? row["updatedAt"]
        : new Date().toISOString();
  const updatedBy =
    typeof row?.["updated_by"] === "string"
      ? row["updated_by"]
      : typeof row?.["updatedBy"] === "string"
        ? row["updatedBy"]
        : null;

  return {
    enabled,
    welcomeMessage: rawMessage || DEFAULT_WHATSAPP_WELCOME_MESSAGE,
    apiBaseUrl: resolveEffectiveReawapBaseUrl(rawBaseUrl),
    apiKeyConfigured: Boolean(getReawapApiKey()),
    updatedAt,
    updatedBy,
    storageBackend,
  };
}

async function tryAutoBootstrapTable(): Promise<boolean> {
  if (bootstrapSucceeded) return true;
  if (Date.now() - bootstrapAttemptedAt < BOOTSTRAP_RETRY_COOLDOWN_MS) return false;
  bootstrapAttemptedAt = Date.now();
  if (!getResolvedDatabaseUrl()) return false;
  try {
    const res = await executeDatabaseSql(WHATSAPP_WELCOME_SETUP_SQL);
    if (res.ok) {
      bootstrapSucceeded = true;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function readSettingsDirectSql(): Promise<Record<string, unknown> | null> {
  const dbUrl = getResolvedDatabaseUrl();
  if (!dbUrl) return null;
  const { default: postgres } = await import("postgres");
  const isLocal = /^postgres(?:ql)?:\/\/[^/]*@(?:localhost|127\.0\.0\.1|::1)(?:[:/]|$)/i.test(
    dbUrl,
  );
  const sql = postgres(dbUrl, {
    prepare: false,
    max: 1,
    connect_timeout: 8,
    idle_timeout: 5,
    ssl: isLocal ? false : "require",
  });
  try {
    const rows = await sql<Array<Record<string, unknown>>>`
      SELECT id, enabled, welcome_message, api_base_url, updated_at, updated_by
      FROM public.whatsapp_welcome_settings
      WHERE id = 'global'
      LIMIT 1
    `;
    const row = rows[0] ?? null;
    if (!row) return null;
    return {
      ...row,
      updated_at:
        row["updated_at"] instanceof Date ? row["updated_at"].toISOString() : row["updated_at"],
    };
  } finally {
    await sql.end({ timeout: 2 }).catch(() => {});
  }
}

async function upsertSettingsDirectSql(payload: {
  enabled: boolean;
  welcome_message: string;
  api_base_url: string;
  updated_at: string;
  updated_by: string | null;
}): Promise<boolean> {
  const dbUrl = getResolvedDatabaseUrl();
  if (!dbUrl) return false;
  const { default: postgres } = await import("postgres");
  const isLocal = /^postgres(?:ql)?:\/\/[^/]*@(?:localhost|127\.0\.0\.1|::1)(?:[:/]|$)/i.test(
    dbUrl,
  );
  const sql = postgres(dbUrl, {
    prepare: false,
    max: 1,
    connect_timeout: 8,
    idle_timeout: 5,
    ssl: isLocal ? false : "require",
  });
  try {
    await sql`
      INSERT INTO public.whatsapp_welcome_settings (
        id,
        enabled,
        welcome_message,
        api_base_url,
        updated_at,
        updated_by
      )
      VALUES (
        'global',
        ${payload.enabled},
        ${payload.welcome_message},
        ${payload.api_base_url},
        ${payload.updated_at}::timestamptz,
        ${payload.updated_by}::uuid
      )
      ON CONFLICT (id) DO UPDATE SET
        enabled = EXCLUDED.enabled,
        welcome_message = EXCLUDED.welcome_message,
        api_base_url = EXCLUDED.api_base_url,
        updated_at = EXCLUDED.updated_at,
        updated_by = EXCLUDED.updated_by
    `;
    await sql.unsafe("NOTIFY pgrst, 'reload schema';").catch(() => {});
    return true;
  } finally {
    await sql.end({ timeout: 2 }).catch(() => {});
  }
}

export function clearWhatsAppWelcomeCache(): void {
  cachedSettings = null;
}

export function resetWhatsAppWelcomeStateForTests(): void {
  cachedSettings = null;
  bootstrapAttemptedAt = 0;
  bootstrapSucceeded = false;
  recentlySentUserIds.clear();
}

export async function getWhatsAppWelcomeSettings(options?: {
  bypassCache?: boolean;
  admin?: SupabaseClient<Database>;
}): Promise<WhatsAppWelcomeSettings> {
  const bypass =
    Boolean(options?.bypassCache) ||
    Boolean(options?.admin) ||
    (typeof process !== "undefined" && Boolean(process.env["VITEST"]));

  if (!bypass && cachedSettings && cachedSettings.expiresAt > Date.now()) {
    return {
      ...cachedSettings.value,
      apiKeyConfigured: Boolean(getReawapApiKey()),
    };
  }

  try {
    const db = options?.admin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const primaryRes = await (db as any)
      .from("whatsapp_welcome_settings")
      .select("id, enabled, welcome_message, api_base_url, updated_at, updated_by")
      .eq("id", "global")
      .maybeSingle();

    if (!primaryRes.error) {
      const normalized = normalizeSettingsRecord(
        (primaryRes.data ?? null) as Record<string, unknown> | null,
        "whatsapp_welcome_settings",
      );
      if (!bypass) {
        cachedSettings = { value: normalized, expiresAt: Date.now() + SETTINGS_CACHE_TTL_MS };
      }
      return normalized;
    }

    if (isMissingTableError(primaryRes.error)) {
      if (!options?.admin) {
        const directRow = await readSettingsDirectSql().catch(() => null);
        if (directRow) {
          const normalized = normalizeSettingsRecord(directRow, "whatsapp_welcome_settings");
          if (!bypass) {
            cachedSettings = { value: normalized, expiresAt: Date.now() + SETTINGS_CACHE_TTL_MS };
          }
          return normalized;
        }
      }

      const fallbackRes = await db
        .from("munowatch_sync_logs")
        .select("stats_snapshot, started_at")
        .eq("trigger_type", FALLBACK_LOG_TRIGGER)
        .order("started_at", { ascending: false })
        .limit(1);

      if (!fallbackRes.error && fallbackRes.data && fallbackRes.data.length > 0) {
        const snapshot = fallbackRes.data[0]?.stats_snapshot as Record<string, unknown> | null;
        if (snapshot && typeof snapshot === "object") {
          const normalized = normalizeSettingsRecord(snapshot, "fallback_log");
          if (!bypass) {
            cachedSettings = { value: normalized, expiresAt: Date.now() + SETTINGS_CACHE_TTL_MS };
          }
          return normalized;
        }
      }
    }
  } catch {
    // Fall through to safe default settings
  }

  const fallback = normalizeSettingsRecord(null, "default");
  if (!bypass) {
    cachedSettings = { value: fallback, expiresAt: Date.now() + 10_000 };
  }
  return fallback;
}

export async function updateWhatsAppWelcomeSettings(input: {
  enabled?: boolean;
  welcomeMessage?: string;
  apiBaseUrl?: string | null;
  updatedBy?: string | null;
  admin?: SupabaseClient<Database>;
}): Promise<WhatsAppWelcomeSettings> {
  const current = await getWhatsAppWelcomeSettings({ bypassCache: true, admin: input.admin });
  const nextEnabled = typeof input.enabled === "boolean" ? input.enabled : current.enabled;
  const nextMessage =
    typeof input.welcomeMessage === "string"
      ? input.welcomeMessage.trim()
      : current.welcomeMessage;

  if (!nextMessage || nextMessage.length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Welcome message must be between 1 and ${MAX_MESSAGE_LENGTH} characters.`);
  }

  let nextBaseUrl = current.apiBaseUrl;
  if (input.apiBaseUrl !== undefined) {
    const trimmedUrl = (input.apiBaseUrl ?? "").trim();
    if (!trimmedUrl) {
      nextBaseUrl = resolveEffectiveReawapBaseUrl(null);
    } else {
      const validated = validateReawapBaseUrl(trimmedUrl);
      if (!validated) {
        throw new Error(
          "API Base URL must be a valid public HTTPS URL (for example, https://reawap.com/api/v1).",
        );
      }
      nextBaseUrl = validated;
    }
  }

  const nowIso = new Date().toISOString();
  const payload = {
    id: "global",
    enabled: nextEnabled,
    welcome_message: nextMessage,
    api_base_url: nextBaseUrl,
    updated_at: nowIso,
    updated_by: input.updatedBy ?? null,
  };

  const db = input.admin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let upsertRes = await (db as any)
    .from("whatsapp_welcome_settings")
    .upsert(payload, { onConflict: "id" });

  if (upsertRes.error && isMissingTableError(upsertRes.error)) {
    const created = await tryAutoBootstrapTable();
    if (created) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      upsertRes = await (db as any)
        .from("whatsapp_welcome_settings")
        .upsert(payload, { onConflict: "id" });
    }
  }

  let storageBackend: WhatsAppWelcomeSettings["storageBackend"] = "whatsapp_welcome_settings";

  if (upsertRes.error) {
    if (!isMissingTableError(upsertRes.error)) {
      throw new Error(sanitizeServerError(upsertRes.error, "Could not save welcome message settings."));
    }

    // PostgREST schema cache may still be reloading after auto-bootstrap — write directly via Postgres.
    let savedDirect = false;
    let directError: unknown = null;
    if (!input.admin && getResolvedDatabaseUrl()) {
      try {
        await tryAutoBootstrapTable();
        savedDirect = await upsertSettingsDirectSql({
          enabled: nextEnabled,
          welcome_message: nextMessage,
          api_base_url: nextBaseUrl,
          updated_at: nowIso,
          updated_by: input.updatedBy ?? null,
        });
      } catch (err) {
        directError = err;
      }
    }

    if (!savedDirect) {
      const fallbackInsert = await db.from("munowatch_sync_logs").insert({
        trigger_type: FALLBACK_LOG_TRIGGER,
        status: "completed",
        started_at: nowIso,
        finished_at: nowIso,
        stats_snapshot: payload,
      });
      if (fallbackInsert.error) {
        throw new Error(
          sanitizeServerError(
            directError ?? upsertRes.error ?? fallbackInsert.error,
            "Could not save welcome message settings. Please run the whatsapp_welcome_settings SQL migration.",
          ),
        );
      }
      storageBackend = "fallback_log";
    }
  }

  const updated = normalizeSettingsRecord(payload, storageBackend);
  cachedSettings = { value: updated, expiresAt: Date.now() + SETTINGS_CACHE_TTL_MS };
  return updated;
}

/**
 * Sends a single WhatsApp text message via Reawap API v1:
 * POST {baseUrl}/messages  with Bearer token and JSON body { to, text }.
 */
export async function sendReawapWhatsAppMessage(params: {
  to: string;
  text: string;
  baseUrl?: string | null;
  apiKey?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<ReawapSendResult> {
  const startedAt = Date.now();
  const normalizedPhone = normalizeWhatsAppRecipient(params.to);
  if (!normalizedPhone) {
    return {
      ok: false,
      code: "INVALID_PHONE",
      error: "Enter a valid phone number with country code (for example, +256772123456).",
      httpStatus: 400,
      latencyMs: 0,
    };
  }

  const trimmedText = params.text.trim().slice(0, MAX_MESSAGE_LENGTH);
  if (!trimmedText) {
    return {
      ok: false,
      code: "INVALID_MESSAGE",
      error: "Message text cannot be empty.",
      httpStatus: 400,
      latencyMs: 0,
    };
  }

  const apiKey = params.apiKey !== undefined ? params.apiKey?.trim() || null : getReawapApiKey();
  if (!apiKey) {
    return {
      ok: false,
      code: "NOT_CONFIGURED",
      error: "REAWAP_API_KEY is not configured in server environment secrets.",
      httpStatus: 503,
      latencyMs: 0,
    };
  }

  const baseUrl = resolveEffectiveReawapBaseUrl(params.baseUrl);
  if (!validateReawapBaseUrl(baseUrl)) {
    return {
      ok: false,
      code: "INVALID_BASE_URL",
      error: "Configured Reawap API base URL must be an official Reawap HTTPS host.",
      httpStatus: 400,
      latencyMs: 0,
    };
  }

  const endpoint = `${baseUrl}/messages`;
  const timeoutMs = params.timeoutMs ?? TEST_SEND_TIMEOUT_MS;
  const fetchFn = params.fetchImpl ?? fetch;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        to: normalizedPhone,
        text: trimmedText,
      }),
      signal: ctrl.signal,
    });

    const latencyMs = Date.now() - startedAt;
    const rawBody = await res.text().catch(() => "");
    let parsed: Record<string, unknown> | null = null;
    if (rawBody) {
      try {
        const json = JSON.parse(rawBody) as unknown;
        if (json && typeof json === "object" && !Array.isArray(json)) {
          parsed = json as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }
    }

    if (res.ok) {
      const id =
        typeof parsed?.["id"] === "string"
          ? parsed["id"]
          : typeof parsed?.["messageId"] === "string"
            ? parsed["messageId"]
            : null;
      const status = typeof parsed?.["status"] === "string" ? parsed["status"] : "queued";
      return {
        ok: true,
        messageId: id,
        status,
        httpStatus: res.status,
        to: normalizedPhone,
        latencyMs,
      };
    }

    const upstreamCode =
      typeof parsed?.["code"] === "string"
        ? parsed["code"].toLowerCase()
        : typeof parsed?.["error"] === "string"
          ? parsed["error"].toLowerCase()
          : "";
    const upstreamMsg =
      typeof parsed?.["message"] === "string"
        ? sanitizeServerError(parsed["message"])
        : typeof parsed?.["error"] === "string"
          ? sanitizeServerError(parsed["error"])
          : `Reawap API returned HTTP ${res.status}.`;

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        code: "UNAUTHORIZED",
        error: "Reawap API key was rejected. Check REAWAP_API_KEY in server secrets.",
        httpStatus: res.status,
        latencyMs,
      };
    }
    if (res.status === 400 || upstreamCode.includes("invalid_phone")) {
      return {
        ok: false,
        code: "INVALID_PHONE",
        error: upstreamMsg || "Recipient phone number was rejected by Reawap.",
        httpStatus: res.status,
        latencyMs,
      };
    }
    if (res.status === 409 || upstreamCode.includes("number_offline")) {
      return {
        ok: false,
        code: "NUMBER_OFFLINE",
        error: "Your linked WhatsApp number in Reawap is currently offline or disconnected.",
        httpStatus: res.status,
        latencyMs,
      };
    }
    if (
      res.status === 422 ||
      upstreamCode.includes("not_on_whatsapp") ||
      upstreamCode.includes("recipient_unsubscribed")
    ) {
      return {
        ok: false,
        code: "NOT_ON_WHATSAPP",
        error: upstreamMsg || "Recipient is not registered on WhatsApp or has opted out.",
        httpStatus: res.status,
        latencyMs,
      };
    }
    if (res.status === 429 || upstreamCode.includes("rate_limited")) {
      return {
        ok: false,
        code: "RATE_LIMITED",
        error: "Reawap rate limit reached (60 messages/min). Please try again shortly.",
        httpStatus: res.status,
        latencyMs,
      };
    }

    return {
      ok: false,
      code: "UPSTREAM_ERROR",
      error: upstreamMsg,
      httpStatus: res.status,
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      code: isAbort ? "TIMEOUT" : "UPSTREAM_ERROR",
      error: isAbort
        ? "Timed out waiting for Reawap WhatsApp API."
        : sanitizeServerError(err),
      httpStatus: isAbort ? 504 : 502,
      latencyMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Dispatches the configured WhatsApp welcome message after a new user registers.
 * Never throws and always finishes within a short bounded timeout so signup stays fast and reliable.
 */
export async function sendSignupWelcomeWhatsApp(params: {
  userId?: string | null;
  phone?: string | null;
  fullName?: string | null;
}): Promise<ReawapSendResult> {
  if (typeof process !== "undefined" && process.env["VITEST"]) {
    return {
      ok: false,
      code: "DISABLED",
      error: "Skipped in test environment.",
      httpStatus: 200,
      latencyMs: 0,
    };
  }

  const normalizedPhone = normalizeWhatsAppRecipient(params.phone);
  if (!normalizedPhone) {
    return {
      ok: false,
      code: "INVALID_PHONE",
      error: "No valid phone number on signup.",
      httpStatus: 400,
      latencyMs: 0,
    };
  }

  const dedupeKey = params.userId?.trim() || normalizedPhone;
  if (recentlySentUserIds.has(dedupeKey)) {
    return {
      ok: true,
      messageId: null,
      status: "already_queued",
      httpStatus: 200,
      to: normalizedPhone,
      latencyMs: 0,
    };
  }

  try {
    const settings = await getWhatsAppWelcomeSettings();
    if (!settings.enabled) {
      return {
        ok: false,
        code: "DISABLED",
        error: "WhatsApp welcome messages are currently disabled.",
        httpStatus: 200,
        latencyMs: 0,
      };
    }

    if (!settings.apiKeyConfigured) {
      return {
        ok: false,
        code: "NOT_CONFIGURED",
        error: "REAWAP_API_KEY is not configured.",
        httpStatus: 503,
        latencyMs: 0,
      };
    }

    if (recentlySentUserIds.size >= 500) {
      recentlySentUserIds.clear();
    }
    recentlySentUserIds.add(dedupeKey);

    const text = renderWhatsAppWelcomeMessage(settings.welcomeMessage, {
      fullName: params.fullName,
    });

    const result = await sendReawapWhatsAppMessage({
      to: normalizedPhone,
      text,
      baseUrl: settings.apiBaseUrl,
      timeoutMs: SIGNUP_SEND_TIMEOUT_MS,
    });

    if (!result.ok) {
      recentlySentUserIds.delete(dedupeKey);
      console.warn(
        `[WhatsApp Welcome] Delivery skipped/failed (${result.code}): ${sanitizeServerError(result.error)}`,
      );
    }

    return result;
  } catch (err) {
    recentlySentUserIds.delete(dedupeKey);
    console.warn(`[WhatsApp Welcome] Unexpected error: ${sanitizeServerError(err)}`);
    return {
      ok: false,
      code: "UPSTREAM_ERROR",
      error: sanitizeServerError(err),
      httpStatus: 502,
      latencyMs: 0,
    };
  }
}
