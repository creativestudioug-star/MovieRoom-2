// Centralized server-side Admin RBAC, MFA (AAL2) enforcement, and privileged action audit logging.
// SECURITY: Never import in client/browser code. Always runs server-side after requireSupabaseAuth.

import crypto from "node:crypto";
import { getRequest } from "@tanstack/react-start/server";
import { getServerEnv, redactSecretsFromText } from "./env.server";
import { logSecurityEvent } from "./security-log.server";
import { resolveServerSupabaseConfig } from "./supabase-url.server";

export type AdminAuthContext = {
  userId: string;
  claims?: {
    email?: unknown;
    aal?: unknown;
    amr?: unknown;
  };
};

export type AdminSessionStatus = {
  isAdmin: boolean;
  userId: string;
  email: string;
  aal: "aal1" | "aal2";
  hasVerifiedMfa: boolean;
  mfaRequired: boolean;
  mfaPolicyEnforced: boolean;
  mfaSupported: boolean;
  hasRecentEmailOtp?: boolean;
};

export function isAdminMfaPolicyEnforced(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = getServerEnv("REQUIRE_ADMIN_MFA", env)?.toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function maskIpHint(rawIp: string | null | undefined): string {
  const ip = rawIp?.trim();
  if (!ip) return "";
  if (ip.includes(".")) {
    const parts = ip.split(".");
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
    }
  }
  if (ip.includes(":")) {
    const parts = ip.split(":");
    return `${parts.slice(0, 3).join(":")}::/48`;
  }
  return "";
}

function sanitizeMetadata(meta?: Record<string, unknown>): Record<string, unknown> {
  if (!meta) return {};
  try {
    const serialized = JSON.stringify(meta);
    const redacted = redactSecretsFromText(serialized);
    return JSON.parse(redacted) as Record<string, unknown>;
  } catch {
    return {};
  }
}

type CachedAdminAuthRecord = {
  isAdmin: boolean;
  hasVerifiedMfa: boolean;
  mfaLookupFailed?: boolean;
  expiresAt: number;
};

const ADMIN_AUTH_CACHE_TTL_MS = 30_000;
const ADMIN_AUTH_CACHE_MAX_ENTRIES = 500;

const adminAuthStateCache = new Map<string, CachedAdminAuthRecord>();
const adminAuthInFlight = new Map<string, Promise<CachedAdminAuthRecord>>();

/**
 * Immediately clears cached admin role/MFA metadata (called on role changes, MFA updates, and tests).
 */
export function invalidateAdminAuthCache(userId?: string): void {
  if (userId) {
    adminAuthStateCache.delete(userId);
    adminAuthInFlight.delete(userId);
  } else {
    adminAuthStateCache.clear();
    adminAuthInFlight.clear();
  }
}

async function resolveAdminRoleAndMfa(
  userId: string,
  mfaSupported: boolean,
  bypassCache = false,
): Promise<CachedAdminAuthRecord> {
  const now = Date.now();
  if (!bypassCache) {
    const cached = adminAuthStateCache.get(userId);
    if (cached && cached.expiresAt > now) {
      return cached;
    }
    const pending = adminAuthInFlight.get(userId);
    if (pending) {
      return pending;
    }
  }

  const loader = (async (): Promise<CachedAdminAuthRecord> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: isAdminFlag, error: roleErr } = await supabaseAdmin.rpc("has_role", {
      _user_id: userId,
      _role: "admin",
    });

    const isAdmin = !roleErr && isAdminFlag === true;
    let hasVerifiedMfa = false;
    let mfaLookupFailed = false;
    if (isAdmin && mfaSupported && typeof supabaseAdmin.auth?.admin?.getUserById === "function") {
      try {
        const userRes = await supabaseAdmin.auth.admin.getUserById(userId);
        if (userRes.error) {
          mfaLookupFailed = true;
        } else {
          const factors = userRes.data?.user?.factors ?? [];
          hasVerifiedMfa = factors.some((f) => f.status === "verified");
        }
      } catch {
        // Fail closed when MFA factor lookup fails: require AAL2 rather than silently allowing AAL1
        hasVerifiedMfa = false;
        mfaLookupFailed = true;
      }
    }

    const record: CachedAdminAuthRecord = {
      isAdmin,
      hasVerifiedMfa,
      mfaLookupFailed,
      expiresAt: Date.now() + ADMIN_AUTH_CACHE_TTL_MS,
    };

    // Only cache positive lookups when neither role RPC nor MFA factor lookup errored
    if (!roleErr && !mfaLookupFailed) {
      if (adminAuthStateCache.size >= ADMIN_AUTH_CACHE_MAX_ENTRIES) {
        const oldestKey = adminAuthStateCache.keys().next().value;
        if (oldestKey !== undefined) adminAuthStateCache.delete(oldestKey);
      }
      adminAuthStateCache.set(userId, record);
    }

    return record;
  })().finally(() => {
    adminAuthInFlight.delete(userId);
  });

  if (!bypassCache) {
    adminAuthInFlight.set(userId, loader);
  }
  return loader;
}

export async function inspectAdminSession(
  ctx: AdminAuthContext,
  options?: { bypassCache?: boolean },
): Promise<AdminSessionStatus> {
  const email = typeof ctx.claims?.email === "string" ? ctx.claims.email : "";
  // Always evaluate AAL & MFA policy live from the verified JWT and env — never cached
  const aal: "aal1" | "aal2" = ctx.claims?.aal === "aal2" ? "aal2" : "aal1";
  const cfg = resolveServerSupabaseConfig();
  const mfaSupported = Boolean(cfg.url && cfg.publishableKey);
  const mfaPolicyEnforced = isAdminMfaPolicyEnforced();

  const { isAdmin, hasVerifiedMfa, mfaLookupFailed } = await resolveAdminRoleAndMfa(
    ctx.userId,
    mfaSupported,
    options?.bypassCache ?? false,
  );

  const mfaRequired =
    isAdmin &&
    mfaSupported &&
    aal !== "aal2" &&
    (hasVerifiedMfa || mfaPolicyEnforced || Boolean(mfaLookupFailed));

  return {
    isAdmin,
    userId: ctx.userId,
    email,
    aal,
    hasVerifiedMfa,
    mfaRequired,
    mfaPolicyEnforced,
    mfaSupported,
    hasRecentEmailOtp: hasRecentEmailOtpAmr(ctx.claims?.amr),
  };
}

/**
 * Enforces server-side Admin RBAC and MFA (AAL2) verification on every admin server function.
 * Throws "Forbidden" if the caller is not an admin, or "MFA_REQUIRED: ..." if MFA step-up is needed.
 */
export async function requireAdminAccess(
  ctx: AdminAuthContext,
  options?: { allowMfaSetup?: boolean },
): Promise<AdminSessionStatus> {
  let req: Request | null = null;
  try {
    req = getRequest();
  } catch {
    req = null;
  }

  const status = await inspectAdminSession(ctx);
  if (!status.isAdmin) {
    logSecurityEvent({
      event: "auth.forbidden",
      severity: "high",
      request: req,
      userId: ctx.userId,
      statusCode: 403,
      reason: "non_admin_access_attempt",
    });
    throw new Error("Forbidden: Admin access required");
  }
  if (!options?.allowMfaSetup && status.mfaRequired) {
    logSecurityEvent({
      event: "admin.mfa_required",
      severity: "warn",
      request: req,
      userId: ctx.userId,
      statusCode: 403,
      reason: "admin_aal2_required",
    });
    throw new Error(
      "MFA_REQUIRED: Multi-factor authentication verification is required for admin actions.",
    );
  }
  if (
    !options?.allowMfaSetup &&
    req &&
    status.isAdmin &&
    status.mfaSupported &&
    (status.hasVerifiedMfa || status.mfaPolicyEnforced) &&
    !verifyAdminPanelUnlockCookie(req, ctx.userId)
  ) {
    logSecurityEvent({
      event: "admin.mfa_required",
      severity: "warn",
      request: req,
      userId: ctx.userId,
      statusCode: 403,
      reason: "admin_panel_unlock_required",
    });
    throw new Error(
      "MFA_REQUIRED: Please enter your authenticator code to access the admin panel.",
    );
  }
  return status;
}

export type AdminAuditInput = {
  actor: Pick<AdminSessionStatus, "userId" | "email" | "aal">;
  action: string;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
};

/**
 * Records a privileged admin action to the immutable `public.admin_audit_logs` table.
 * Redacts secrets from metadata and fails safely without breaking the underlying action
 * if the audit table has not been migrated yet.
 */
export async function logAdminAction(input: AdminAuditInput): Promise<void> {
  let ipHint = "";
  let userAgent = "";
  try {
    const req = getRequest();
    const { getClientIpAddress } = await import("./rate-limit.server");
    const ip = getClientIpAddress(req);
    const rawIp = ip === "unknown" ? "" : ip;
    ipHint = maskIpHint(rawIp);
    userAgent = (req?.headers.get("user-agent") ?? "").slice(0, 240);
  } catch {
    // Non-request context (e.g. unit tests)
  }

  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const row = {
      actor_user_id: input.actor.userId,
      actor_email: input.actor.email || "",
      action: input.action.slice(0, 120),
      target_type: (input.targetType ?? "").slice(0, 80),
      target_id: (input.targetId ?? "").slice(0, 120),
      metadata: sanitizeMetadata(input.metadata),
      ip_hint: ipHint,
      user_agent: userAgent,
      aal: input.actor.aal,
    };
    // Cast through unknown because admin_audit_logs is added via Phase 1 SQL migration
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (supabaseAdmin as any).from("admin_audit_logs").insert(row);
  } catch {
    // Never fail an admin operation solely because the audit migration is pending
  }

  let req: Request | null = null;
  try {
    req = getRequest();
  } catch {
    req = null;
  }
  const isRoleChange = /role/i.test(input.action);
  logSecurityEvent({
    event: isRoleChange ? "admin.role_changed" : "admin.action",
    severity: isRoleChange ? "high" : "info",
    request: req,
    userId: input.actor.userId,
    statusCode: 200,
    reason: input.action,
    details: {
      targetType: input.targetType ?? "",
      targetId: input.targetId ?? "",
      aal: input.actor.aal,
      ...(input.metadata ?? {}),
    },
  });
}

/**
 * Masks an email address for UI display (e.g., "cr***@gmail.com").
 */
export function maskAdminEmailForDisplay(email: string | null | undefined): string {
  const trimmed = (email ?? "").trim();
  const at = trimmed.indexOf("@");
  if (at <= 0) return "your admin email";
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

/**
 * Verifies that a cryptographically verified Supabase JWT `amr` claim contains a recent
 * email OTP / magic-link authentication proof (within `maxAgeSec`, default 10 minutes).
 */
export function hasRecentEmailOtpAmr(
  amr: unknown,
  nowSec = Math.floor(Date.now() / 1000),
  maxAgeSec = 600,
): boolean {
  if (!Array.isArray(amr)) return false;
  for (const entry of amr) {
    if (!entry || typeof entry !== "object") continue;
    const method = (entry as { method?: unknown }).method;
    const timestamp = (entry as { timestamp?: unknown }).timestamp;
    if (
      (method === "otp" || method === "magiclink") &&
      typeof timestamp === "number" &&
      Number.isFinite(timestamp) &&
      timestamp <= nowSec + 60 &&
      nowSec - timestamp <= maxAgeSec
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies that a cryptographically verified Supabase JWT `amr` claim contains a fresh
 * TOTP authenticator verification proof (within `maxAgeSec`, default 5 minutes).
 */
export function hasRecentTotpAmr(
  amr: unknown,
  nowSec = Math.floor(Date.now() / 1000),
  maxAgeSec = 300,
): boolean {
  if (!Array.isArray(amr)) return false;
  for (const entry of amr) {
    if (!entry || typeof entry !== "object") continue;
    const method = (entry as { method?: unknown }).method;
    const timestamp = (entry as { timestamp?: unknown }).timestamp;
    if (
      method === "totp" &&
      typeof timestamp === "number" &&
      Number.isFinite(timestamp) &&
      timestamp <= nowSec + 60 &&
      nowSec - timestamp <= maxAgeSec
    ) {
      return true;
    }
  }
  return false;
}

export const ADMIN_PANEL_UNLOCK_COOKIE_NAME = "ms_admin_panel_unlock";
const ADMIN_PANEL_UNLOCK_TTL_SECONDS = 3600;
let ephemeralPanelCookieSecret: string | null = null;

function getAdminPanelCookieSigningSecret(): string {
  const configured =
    getServerEnv("CRON_SECRET") ||
    getServerEnv("SUPABASE_SERVICE_ROLE_KEY");
  if (configured) {
    return crypto.createHash("sha256").update(`ms-admin-panel-unlock:${configured}`).digest("hex");
  }
  if (!ephemeralPanelCookieSecret) {
    ephemeralPanelCookieSecret = crypto.randomBytes(32).toString("hex");
  }
  return ephemeralPanelCookieSecret;
}

function isSecurePanelRequest(request: Request): boolean {
  if (request.url.startsWith("https://")) return true;
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return proto === "https";
}

function signAdminPanelUnlockToken(userId: string, expSec: number): string {
  const payload = `v1.${userId}.${expSec}`;
  const sig = crypto
    .createHmac("sha256", getAdminPanelCookieSigningSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function readPanelCookieValue(request: Request, cookieName: string): string | null {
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

export function createAdminPanelUnlockCookieHeader(userId: string, request: Request): string {
  const expSec = Math.floor(Date.now() / 1000) + ADMIN_PANEL_UNLOCK_TTL_SECONDS;
  const token = signAdminPanelUnlockToken(userId, expSec);
  const secure = isSecurePanelRequest(request);
  return [
    `${ADMIN_PANEL_UNLOCK_COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${ADMIN_PANEL_UNLOCK_TTL_SECONDS}`,
    secure ? "SameSite=None; Secure; Partitioned" : "SameSite=Lax",
  ].join("; ");
}

export function clearAdminPanelUnlockCookieHeader(request: Request): string {
  const secure = isSecurePanelRequest(request);
  return [
    `${ADMIN_PANEL_UNLOCK_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    secure ? "SameSite=None; Secure; Partitioned" : "SameSite=Lax",
  ].join("; ");
}

export function verifyAdminPanelUnlockCookie(
  request: Request,
  expectedUserId: string,
  nowMs = Date.now(),
): boolean {
  const raw = readPanelCookieValue(request, ADMIN_PANEL_UNLOCK_COOKIE_NAME);
  if (!raw) return false;
  const parts = raw.split(".");
  if (parts.length !== 4) return false;
  const [ver, userId, expStr, providedSig] = parts;
  if (ver !== "v1" || !userId || userId !== expectedUserId || !expStr || !providedSig) {
    return false;
  }
  const expSec = Number.parseInt(expStr, 10);
  if (!Number.isFinite(expSec) || expSec * 1000 <= nowMs) return false;
  const expectedSig = signAdminPanelUnlockToken(userId, expSec).split(".")[3] ?? "";
  try {
    const a = Buffer.from(providedSig, "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * Deletes all enrolled MFA factors for a verified admin user during an authenticated
 * email-verified MFA recovery flow using the Supabase Admin Auth API.
 */
export async function deleteAllUserMfaFactors(userId: string): Promise<number> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const cfg = resolveServerSupabaseConfig();

  const factorIds = new Set<string>();

  if (typeof supabaseAdmin.auth?.admin?.mfa?.listFactors === "function") {
    const listRes = await supabaseAdmin.auth.admin.mfa.listFactors({ userId });
    for (const f of listRes.data?.factors ?? []) {
      if (f?.id) factorIds.add(f.id);
    }
  }

  if (factorIds.size === 0 && typeof supabaseAdmin.auth?.admin?.getUserById === "function") {
    const userRes = await supabaseAdmin.auth.admin.getUserById(userId);
    for (const f of userRes.data?.user?.factors ?? []) {
      if (f?.id) factorIds.add(f.id);
    }
  }

  let removed = 0;
  for (const id of factorIds) {
    if (typeof supabaseAdmin.auth?.admin?.mfa?.deleteFactor === "function") {
      const delRes = await supabaseAdmin.auth.admin.mfa.deleteFactor({ id, userId });
      if (!delRes.error) {
        removed += 1;
        continue;
      }
    }

    if (cfg.url && cfg.serviceRoleKey) {
      const restRes = await fetch(
        `${cfg.url}/auth/v1/admin/users/${encodeURIComponent(userId)}/factors/${encodeURIComponent(id)}`,
        {
          method: "DELETE",
          headers: {
            apikey: cfg.serviceRoleKey,
            Authorization: `Bearer ${cfg.serviceRoleKey}`,
          },
        },
      );
      if (restRes.ok) {
        removed += 1;
        continue;
      }
    }

    throw new Error("Could not remove existing authenticator factor. Please try again.");
  }

  return removed;
}
