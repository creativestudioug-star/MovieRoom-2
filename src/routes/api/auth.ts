// Unified server-side authentication endpoint for Web & API clients.
// Enforces atomic progressive account lockouts (5 fails -> 15m -> 30m -> 1h),
// adaptive distributed IP rate limiting (Upstash Redis + memory fallback),
// trusted Vercel proxy IP extraction, anti-enumeration, and structured redacted security logging
// while preserving native Supabase Auth sessions and RLS.

import { createFileRoute } from "@tanstack/react-router";
import {
  buildPhoneLookupCandidates,
  createServerAuthClient,
  invalidateMobileAuthCacheForUser,
  resolveMobileBearerUser,
} from "@/lib/mobile-auth.server";
import { invalidateAuthCacheForUser } from "@/integrations/supabase/auth-middleware";
import { resolveTrustedEmailSiteOrigin } from "@/lib/env.server";
import { buildStrictCorsHeaders } from "@/lib/http-security.server";
import {
  GENERIC_LOGIN_FAILURE_MESSAGE,
  buildAccountLockedResponse,
  checkAccountLockout,
  enforceAuthEndpointRateLimits,
  lookupUserSecurityMetaByEmail,
  normalizeEmailForSecurity,
  recordFailedLoginAttempt,
  resetAccountLockout,
} from "@/lib/auth-security.server";
import { normaliseUgPhone } from "@/lib/subscription-rules";
import { logSecurityEvent } from "@/lib/security-log.server";
import {
  buildMaintenanceAuthBlockedResponse,
  clearAdminBypassCookieHeader,
  createAdminBypassCookieHeader,
  getMaintenanceSettings,
  verifyUserHasAdminRole,
} from "@/lib/maintenance.server";
import { WebAuthBodySchema, parseStrictJsonBody } from "@/lib/validation.server";

const GENERIC_RESET_MESSAGE =
  "If an account exists for that address, a reset link is on its way.";
const GENERIC_RESEND_MESSAGE =
  "If an unconfirmed account exists for that email, a confirmation link has been sent.";
const GENERIC_SIGNUP_CONFIRM_MESSAGE =
  "If this email is eligible, a confirmation link has been sent. Check your inbox or sign in if you already have an account.";
const AUTH_UPSTREAM_TIMEOUT_MS = 22_000;
const AUTH_UPSTREAM_UNAVAILABLE_MESSAGE =
  "The sign-in service is temporarily unavailable or slow to respond. Please try again in a moment.";

function isUpstreamAuthError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { status?: unknown; name?: unknown; message?: unknown; code?: unknown };
  if (typeof err.status === "number" && (err.status === 0 || err.status >= 500 || err.status === 408)) {
    return true;
  }
  const name = typeof err.name === "string" ? err.name : "";
  if (/AuthRetryableFetchError|AbortError|TimeoutError/i.test(name)) return true;
  const msg = typeof err.message === "string" ? err.message : "";
  return /upstream request timeout|timed out|abort|fetch failed|econnreset|etimedout|502|503|504|network/i.test(
    msg,
  );
}

async function runWithUpstreamTimeout<T>(
  work: Promise<T>,
  timeoutMs = AUTH_UPSTREAM_TIMEOUT_MS,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type WebAuthSessionPayload = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expires_at?: number | undefined;
};

export type WebAuthHandlerDeps = {
  nowMs?: () => number;
  resolveUserSecurityMeta?: (email: string) => Promise<{ userId: string | null; isAdmin: boolean }>;
  authenticateWithPassword?: (
    email: string,
    password: string,
  ) => Promise<
    | {
        ok: true;
        session: WebAuthSessionPayload;
        user: { id: string; email: string; user_metadata?: Record<string, unknown> };
      }
    | { ok: false }
  >;
  registerAccount?: (params: {
    email: string;
    password: string;
    fullName: string;
    phone: string;
    referralCode: string;
    emailRedirectTo: string;
  }) => Promise<
    | {
        ok: true;
        session: WebAuthSessionPayload | null;
        user: { id: string; email: string } | null;
        duplicateOrHidden: boolean;
      }
    | { ok: false; message: string }
  >;
  requestPasswordReset?: (email: string, redirectTo: string) => Promise<void>;
  resendVerificationEmail?: (email: string, redirectTo: string) => Promise<void>;
  verifyOtpCode?: (params: {
    email: string;
    token: string;
    type: "email" | "signup" | "recovery" | "magiclink" | "email_change";
  }) => Promise<
    | {
        ok: true;
        session: WebAuthSessionPayload | null;
        user: { id: string; email: string } | null;
      }
    | { ok: false }
  >;
};

function authJson(
  payload: unknown,
  status: number,
  request: Request,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store, no-cache, must-revalidate",
      "CDN-Cache-Control": "no-store",
      Pragma: "no-cache",
      ...buildStrictCorsHeaders(request, ["POST", "OPTIONS"]),
      ...(extraHeaders ?? {}),
    },
  });
}

async function revokeTransientNonAdminSession(
  userId: string | null | undefined,
  accessToken: string | null | undefined,
  scope: "local" | "global" = "local",
): Promise<void> {
  if (userId) {
    invalidateMobileAuthCacheForUser(userId);
    invalidateAuthCacheForUser(userId);
  }
  try {
    const sb = await createServerAuthClient();
    if (!sb) {
      if (userId) {
        const { revokeLocalUserSessions } = await import(
          "@/integrations/supabase/local-store.server"
        );
        revokeLocalUserSessions(userId);
      }
      return;
    }
    if (accessToken) {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      await supabaseAdmin.auth.admin.signOut(accessToken, scope).catch(() => {});
    }
  } catch {
    // Best-effort revocation; caller never receives tokens
  }
}

async function resolveNormalizedEmailFromIdentifier(identifier: string): Promise<string> {
  const trimmed = identifier.trim();
  if (!trimmed) return "";
  if (trimmed.includes("@")) {
    return normalizeEmailForSecurity(trimmed);
  }

  const candidates = buildPhoneLookupCandidates(trimmed);
  if (candidates.length === 0) return normalizeEmailForSecurity(trimmed);

  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await supabaseAdmin
      .from("profiles")
      .select("email")
      .in("phone", candidates)
      .limit(2);
    if (Array.isArray(data) && data.length === 1 && data[0]?.email) {
      return normalizeEmailForSecurity(data[0].email);
    }
  } catch {
    // Fall back to normalized identifier so lockouts still apply
  }
  return normalizeEmailForSecurity(trimmed);
}

/**
 * Core HTTP handler for `/api/auth`. Exported so automated security tests can exercise
 * every endpoint, lockout, rate-limit, concurrency, and anti-enumeration scenario directly.
 */
export async function handleWebAuthRequest(
  request: Request,
  deps?: WebAuthHandlerDeps,
): Promise<Response> {
  const parsed = await parseStrictJsonBody(request, WebAuthBodySchema);
  if (!parsed.ok) return parsed.response;

  const body = parsed.data;
  const action = body.action;
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
  const corsHeaders = buildStrictCorsHeaders(request, ["POST", "OPTIONS"]);

  // 1. Login
  if (action === "login") {
    const rawIdentifier = body.identifier || body.email || "";
    const normalizedEmail = await resolveNormalizedEmailFromIdentifier(rawIdentifier);

    // Enforce IP rate limit (10/15m, stricter for suspicious IPs) before hitting Supabase
    const rl = await enforceAuthEndpointRateLimits({
      action: "login",
      request,
      identifier: normalizedEmail,
      corsHeaders,
      nowMs,
    });
    if (!rl.allowed) return rl.response;

    if (!normalizedEmail || !body.password) {
      return authJson({ ok: false, error: GENERIC_LOGIN_FAILURE_MESSAGE }, 401, request);
    }

    // Run security metadata lookup and atomic account lockout check in parallel (both timeout-bounded)
    const [userMeta, preLockout] = await Promise.all([
      deps?.resolveUserSecurityMeta
        ? deps.resolveUserSecurityMeta(normalizedEmail)
        : lookupUserSecurityMetaByEmail(normalizedEmail),
      checkAccountLockout({ email: normalizedEmail, ip: rl.clientIp, nowMs }),
    ]);
    if (preLockout.isLocked) {
      logSecurityEvent({
        event: userMeta.isAdmin ? "auth.admin_login_lockout" : "auth.login_lockout",
        severity: userMeta.isAdmin ? "critical" : "high",
        request,
        ipOverride: rl.clientIp,
        userId: userMeta.userId,
        identifier: normalizedEmail,
        statusCode: 429,
        reason: "login_attempted_during_active_lockout",
        details: {
          failedAttempts: preLockout.failedAttempts,
          lockoutLevel: preLockout.lockoutLevel,
          lockedUntil: preLockout.lockedUntil,
          remainingSeconds: preLockout.remainingSeconds,
          isAdminTarget: userMeta.isAdmin,
        },
      });
      return buildAccountLockedResponse(preLockout, corsHeaders);
    }

    // Perform authentication via injected adapter, Supabase Auth, or local dev fallback
    let authResult:
      | {
          ok: true;
          session: WebAuthSessionPayload;
          user: { id: string; email: string; user_metadata?: Record<string, unknown> };
        }
      | { ok: false; upstreamUnavailable?: boolean };

    if (deps?.authenticateWithPassword) {
      authResult = await deps.authenticateWithPassword(normalizedEmail, body.password);
    } else {
      const sb = await createServerAuthClient();
      if (!sb) {
        const { executeLocalAuth } = await import("@/integrations/supabase/local-store.server");
        const localRes = executeLocalAuth("signInWithPassword", {
          email: normalizedEmail,
          password: body.password,
        });
        const localData = localRes.data as {
          session?: {
            access_token: string;
            refresh_token: string;
            expires_in?: number;
            expires_at?: number;
          };
          user?: { id: string; email?: string; user_metadata?: Record<string, unknown> };
        };
        if (localRes.error || !localData?.session || !localData?.user) {
          authResult = { ok: false };
        } else {
          authResult = {
            ok: true,
            session: {
              access_token: localData.session.access_token,
              refresh_token: localData.session.refresh_token,
              expires_in: localData.session.expires_in ?? 3600,
              ...(localData.session.expires_at !== undefined
                ? { expires_at: localData.session.expires_at }
                : {}),
            },
            user: {
              id: localData.user.id,
              email: localData.user.email ?? normalizedEmail,
              ...(localData.user.user_metadata ? { user_metadata: localData.user.user_metadata } : {}),
            },
          };
        }
      } else {
        try {
          const raced = await runWithUpstreamTimeout(
            sb.auth.signInWithPassword({
              email: normalizedEmail,
              password: body.password,
            }),
          );
          if (raced.timedOut) {
            authResult = { ok: false, upstreamUnavailable: true };
          } else {
            const { data, error } = raced.value;
            if (error) {
              authResult = { ok: false, upstreamUnavailable: isUpstreamAuthError(error) };
            } else if (!data.session || !data.user) {
              authResult = { ok: false };
            } else {
              authResult = {
                ok: true,
                session: {
                  access_token: data.session.access_token,
                  refresh_token: data.session.refresh_token,
                  expires_in: data.session.expires_in,
                  ...(data.session.expires_at !== undefined
                    ? { expires_at: data.session.expires_at }
                    : {}),
                },
                user: {
                  id: data.user.id,
                  email: data.user.email ?? normalizedEmail,
                  ...(data.user.user_metadata ? { user_metadata: data.user.user_metadata } : {}),
                },
              };
            }
          }
        } catch (err) {
          authResult = { ok: false, upstreamUnavailable: isUpstreamAuthError(err) || true };
        }
      }
    }

    if (!authResult.ok) {
      if (authResult.upstreamUnavailable) {
        logSecurityEvent({
          event: "auth.login_failed",
          severity: "warn",
          request,
          ipOverride: rl.clientIp,
          userId: userMeta.userId,
          identifier: normalizedEmail,
          statusCode: 503,
          reason: "upstream_auth_unavailable",
        });
        return authJson(
          {
            ok: false,
            code: "AUTH_SERVICE_UNAVAILABLE",
            error: AUTH_UPSTREAM_UNAVAILABLE_MESSAGE,
          },
          503,
          request,
        );
      }
      const state = await recordFailedLoginAttempt({
        email: normalizedEmail,
        userId: userMeta.userId,
        ip: rl.clientIp,
        request,
        isAdminAccount: userMeta.isAdmin,
        reason: "invalid_credentials",
        nowMs,
      });

      if (state.isLocked) {
        return buildAccountLockedResponse(state, corsHeaders);
      }

      // Generic error message prevents attackers from discovering whether an email exists
      return authJson({ ok: false, error: GENERIC_LOGIN_FAILURE_MESSAGE }, 401, request);
    }

    // Enforce Maintenance Mode: only verified administrators may sign in while active
    const maintenanceSettings = await getMaintenanceSettings();
    const isVerifiedAdmin = deps?.resolveUserSecurityMeta
      ? userMeta.isAdmin
      : userMeta.isAdmin || (await verifyUserHasAdminRole(authResult.user.id));

    if (maintenanceSettings.maintenance_enabled && !isVerifiedAdmin) {
      await revokeTransientNonAdminSession(authResult.user.id, authResult.session.access_token, "global");
      logSecurityEvent({
        event: "auth.login_failed",
        severity: "info",
        request,
        ipOverride: rl.clientIp,
        userId: authResult.user.id,
        identifier: normalizedEmail,
        statusCode: 503,
        reason: "maintenance_mode_non_admin_blocked",
      });
      return buildMaintenanceAuthBlockedResponse(maintenanceSettings, request);
    }

    // Successful authentication: reset failed-attempt counter & lockout progression
    await resetAccountLockout({
      email: normalizedEmail,
      userId: authResult.user.id,
      ip: rl.clientIp,
    });

    logSecurityEvent({
      event: "auth.login_succeeded",
      severity: "info",
      request,
      ipOverride: rl.clientIp,
      userId: authResult.user.id,
      identifier: normalizedEmail,
      statusCode: 200,
      details: { isAdmin: isVerifiedAdmin },
    });

    return authJson(
      {
        ok: true,
        session: authResult.session,
        user: {
          id: authResult.user.id,
          email: authResult.user.email,
        },
      },
      200,
      request,
      {
        "Set-Cookie": isVerifiedAdmin
          ? createAdminBypassCookieHeader(authResult.user.id, request)
          : clearAdminBypassCookieHeader(request),
      },
    );
  }

  // 2. Account Registration
  if (action === "signup") {
    const email = normalizeEmailForSecurity(body.email);
    const rl = await enforceAuthEndpointRateLimits({
      action: "signup",
      request,
      identifier: email,
      corsHeaders,
      nowMs,
    });
    if (!rl.allowed) return rl.response;

    const maintenanceSettings = await getMaintenanceSettings();
    if (maintenanceSettings.maintenance_enabled) {
      return buildMaintenanceAuthBlockedResponse(maintenanceSettings, request);
    }

    if (body.whatsappOptIn === false) {
      return authJson(
        {
          ok: false,
          error: "Please opt in to receive WhatsApp messages from MovieStream to create an account.",
        },
        400,
        request,
      );
    }
    if (body.acceptedTerms === false) {
      return authJson(
        {
          ok: false,
          error: "Please agree to the Terms and Conditions to create an account.",
        },
        400,
        request,
      );
    }

    const fullName = (body.fullName ?? "").trim();
    const rawPhone = (body.phone ?? "").trim();
    const phone = rawPhone ? (normaliseUgPhone(rawPhone) ?? rawPhone) : "";
    const referralCode = (body.referralCode ?? "").trim();
    const consentedAt = new Date().toISOString();
    const whatsappOptIn = body.whatsappOptIn !== false;
    const acceptedTerms = body.acceptedTerms !== false;
    const emailOrigin = resolveTrustedEmailSiteOrigin(request);
    const emailRedirectTo = emailOrigin ? `${emailOrigin}/auth` : "";

    if (deps?.registerAccount) {
      const reg = await deps.registerAccount({
        email,
        password: body.password,
        fullName,
        phone,
        referralCode,
        emailRedirectTo,
      });
      if (!reg.ok) {
        return authJson({ ok: false, error: reg.message }, 400, request);
      }
      if (reg.duplicateOrHidden || !reg.session) {
        return authJson(
          {
            ok: true,
            session: null,
            needsEmailConfirmation: true,
            message: GENERIC_SIGNUP_CONFIRM_MESSAGE,
            user: null,
          },
          200,
          request,
        );
      }
      return authJson(
        {
          ok: true,
          session: reg.session,
          needsEmailConfirmation: false,
          user: reg.user,
        },
        200,
        request,
      );
    }

    const sb = await createServerAuthClient();
    if (!sb) {
      const { executeLocalAuth } = await import("@/integrations/supabase/local-store.server");
      const localRes = executeLocalAuth("signUp", {
        email,
        password: body.password,
        data: {
          full_name: fullName,
          phone,
          whatsapp_invite_status: "pending",
          whatsapp_opt_in: whatsappOptIn,
          whatsapp_opt_in_at: consentedAt,
          terms_accepted: acceptedTerms,
          terms_accepted_at: consentedAt,
          ...(referralCode ? { referral_code: referralCode } : {}),
        },
      });
      if (localRes.error) {
        return authJson(
          { ok: false, error: "Unable to create account. Please verify your details and try again." },
          400,
          request,
        );
      }
      const data = localRes.data as {
        session?: WebAuthSessionPayload | null;
        user?: { id: string; email?: string; identities?: unknown[] } | null;
      };
      if (
        !data.session &&
        (!data.user?.id || (Array.isArray(data.user.identities) && data.user.identities.length === 0))
      ) {
        return authJson(
          {
            ok: true,
            session: null,
            needsEmailConfirmation: true,
            message: GENERIC_SIGNUP_CONFIRM_MESSAGE,
            user: null,
          },
          200,
          request,
        );
      }
      if (data.user?.id && phone) {
        const { sendSignupWelcomeWhatsApp } = await import("@/lib/whatsapp-welcome.server");
        await sendSignupWelcomeWhatsApp({
          userId: data.user.id,
          phone,
          fullName,
        }).catch(() => {});
      }
      return authJson(
        {
          ok: true,
          session: data.session ?? null,
          needsEmailConfirmation: !data.session,
          user: data.user ? { id: data.user.id, email: data.user.email ?? email } : null,
        },
        200,
        request,
      );
    }

    let signUpRes: Awaited<ReturnType<typeof sb.auth.signUp>>;
    try {
      const raced = await runWithUpstreamTimeout(
        sb.auth.signUp({
          email,
          password: body.password,
          options: {
            ...(emailRedirectTo ? { emailRedirectTo } : {}),
            data: {
              full_name: fullName,
              phone,
              whatsapp_invite_status: "pending",
              whatsapp_opt_in: whatsappOptIn,
              whatsapp_opt_in_at: consentedAt,
              terms_accepted: acceptedTerms,
              terms_accepted_at: consentedAt,
              ...(referralCode ? { referral_code: referralCode } : {}),
            },
          },
        }),
      );
      if (raced.timedOut) {
        return authJson(
          {
            ok: false,
            code: "AUTH_SERVICE_UNAVAILABLE",
            error: AUTH_UPSTREAM_UNAVAILABLE_MESSAGE,
          },
          503,
          request,
        );
      }
      signUpRes = raced.value;
    } catch {
      return authJson(
        {
          ok: false,
          code: "AUTH_SERVICE_UNAVAILABLE",
          error: AUTH_UPSTREAM_UNAVAILABLE_MESSAGE,
        },
        503,
        request,
      );
    }

    const { data, error } = signUpRes;

    if (error) {
      if (isUpstreamAuthError(error)) {
        return authJson(
          {
            ok: false,
            code: "AUTH_SERVICE_UNAVAILABLE",
            error: AUTH_UPSTREAM_UNAVAILABLE_MESSAGE,
          },
          503,
          request,
        );
      }
      if (/already registered|already exists/i.test(error.message)) {
        // Anti-enumeration: identical confirmation response
        return authJson(
          {
            ok: true,
            session: null,
            needsEmailConfirmation: true,
            message: GENERIC_SIGNUP_CONFIRM_MESSAGE,
            user: null,
          },
          200,
          request,
        );
      }
      return authJson(
        { ok: false, error: "Unable to create account. Please verify your details and try again." },
        400,
        request,
      );
    }

    if (Array.isArray(data.user?.identities) && data.user.identities.length === 0) {
      return authJson(
        {
          ok: true,
          session: null,
          needsEmailConfirmation: true,
          message: GENERIC_SIGNUP_CONFIRM_MESSAGE,
          user: null,
        },
        200,
        request,
      );
    }

    if (data.user?.id) {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      await supabaseAdmin
        .from("profiles")
        .upsert({ id: data.user.id, email, full_name: fullName, phone }, { onConflict: "id" })
        .then(() => {}, () => {});

      if (phone) {
        const { sendSignupWelcomeWhatsApp } = await import("@/lib/whatsapp-welcome.server");
        await sendSignupWelcomeWhatsApp({
          userId: data.user.id,
          phone,
          fullName,
        }).catch(() => {});
      }
    }

    return authJson(
      {
        ok: true,
        session: data.session
          ? {
              access_token: data.session.access_token,
              refresh_token: data.session.refresh_token,
              expires_in: data.session.expires_in,
              ...(data.session.expires_at !== undefined
                ? { expires_at: data.session.expires_at }
                : {}),
            }
          : null,
        needsEmailConfirmation: !data.session,
        user: data.user ? { id: data.user.id, email: data.user.email ?? email } : null,
      },
      200,
      request,
    );
  }

  // 3. Password Reset Request
  if (action === "forgot-password") {
    const rawIdentifier = body.identifier || body.email || "";
    const email = await resolveNormalizedEmailFromIdentifier(rawIdentifier);

    const rl = await enforceAuthEndpointRateLimits({
      action: "forgot-password",
      request,
      identifier: email,
      corsHeaders,
      nowMs,
    });
    if (!rl.allowed) return rl.response;

    logSecurityEvent({
      event: "auth.password_reset_requested",
      severity: "info",
      request,
      ipOverride: rl.clientIp,
      identifier: email || null,
      statusCode: 200,
    });

    if (email && email.includes("@")) {
      const origin = resolveTrustedEmailSiteOrigin(request);
      if (origin) {
        const redirectTo = `${origin}/reset-password`;
        if (deps?.requestPasswordReset) {
          await deps.requestPasswordReset(email, redirectTo).catch(() => {});
        } else {
          const sb = await createServerAuthClient();
          if (!sb) {
            const { executeLocalAuth } = await import("@/integrations/supabase/local-store.server");
            executeLocalAuth("resetPasswordForEmail", { email });
          } else {
            await sb.auth.resetPasswordForEmail(email, { redirectTo }).catch(() => {});
          }
        }
      }
    }

    // Always return identical 200 response to prevent account enumeration
    return authJson({ ok: true, message: GENERIC_RESET_MESSAGE }, 200, request);
  }

  // 4. Email Verification Resend
  if (action === "resend-verification") {
    const email = normalizeEmailForSecurity(body.email);
    const rl = await enforceAuthEndpointRateLimits({
      action: "resend-verification",
      request,
      identifier: email,
      corsHeaders,
      nowMs,
    });
    if (!rl.allowed) return rl.response;

    const origin = resolveTrustedEmailSiteOrigin(request);
    if (origin) {
      const redirectTo = `${origin}/auth`;
      if (deps?.resendVerificationEmail) {
        await deps.resendVerificationEmail(email, redirectTo).catch(() => {});
      } else {
        const sb = await createServerAuthClient();
        if (sb) {
          await sb.auth
            .resend({
              type: "signup",
              email,
              options: { emailRedirectTo: redirectTo },
            })
            .catch(() => {});
        }
      }
    }

    return authJson({ ok: true, message: GENERIC_RESEND_MESSAGE }, 200, request);
  }

  // 5. OTP Verification (email / signup / recovery / magiclink)
  if (action === "verify-otp") {
    const email = normalizeEmailForSecurity(body.email);
    const rl = await enforceAuthEndpointRateLimits({
      action: "verify-otp",
      request,
      identifier: email,
      corsHeaders,
      nowMs,
    });
    if (!rl.allowed) return rl.response;

    const preLockout = await checkAccountLockout({ email, nowMs });
    if (preLockout.isLocked) {
      return buildAccountLockedResponse(preLockout, corsHeaders);
    }

    let otpResult:
      | {
          ok: true;
          session: WebAuthSessionPayload | null;
          user: { id: string; email: string } | null;
        }
      | { ok: false };

    if (deps?.verifyOtpCode) {
      otpResult = await deps.verifyOtpCode({ email, token: body.token, type: body.type });
    } else {
      const sb = await createServerAuthClient();
      if (!sb) {
        otpResult = { ok: false };
      } else {
        const { data, error } = await sb.auth.verifyOtp({
          email,
          token: body.token,
          type: body.type,
        });
        if (error) {
          otpResult = { ok: false };
        } else {
          otpResult = {
            ok: true,
            session: data.session
              ? {
                  access_token: data.session.access_token,
                  refresh_token: data.session.refresh_token,
                  expires_in: data.session.expires_in,
                  ...(data.session.expires_at !== undefined
                    ? { expires_at: data.session.expires_at }
                    : {}),
                }
              : null,
            user: data.user ? { id: data.user.id, email: data.user.email ?? email } : null,
          };
        }
      }
    }

    if (!otpResult.ok) {
      logSecurityEvent({
        event: "auth.otp_failed",
        severity: "warn",
        request,
        ipOverride: rl.clientIp,
        identifier: email,
        statusCode: 401,
        reason: "invalid_or_expired_otp",
      });
      return authJson(
        { ok: false, error: "Invalid or expired verification code. Please try again." },
        401,
        request,
      );
    }

    const maintenanceSettings = await getMaintenanceSettings();
    if (maintenanceSettings.maintenance_enabled) {
      const otpUserId = otpResult.user?.id ?? null;
      const isOtpAdmin = otpUserId ? await verifyUserHasAdminRole(otpUserId) : false;
      if (!isOtpAdmin) {
        await revokeTransientNonAdminSession(
          otpUserId,
          otpResult.session?.access_token ?? null,
          "global",
        );
        return buildMaintenanceAuthBlockedResponse(maintenanceSettings, request);
      }
    }

    await resetAccountLockout({ email, userId: otpResult.user?.id ?? null });
    return authJson(
      { ok: true, session: otpResult.session, user: otpResult.user },
      200,
      request,
    );
  }

  // 6. Admin / User MFA (TOTP) Verification Guard
  if (action === "mfa-verify-check") {
    const authUser = await resolveMobileBearerUser(request);
    if (!authUser) {
      return authJson({ ok: false, error: "Authentication required." }, 401, request);
    }
    const identifier = authUser.email || authUser.userId;

    if (body.failed) {
      logSecurityEvent({
        event: "auth.otp_failed",
        severity: "high",
        request,
        userId: authUser.userId,
        identifier,
        statusCode: 401,
        reason: "mfa_totp_verification_failed",
      });
      return authJson({ ok: true }, 200, request);
    }

    const rl = await enforceAuthEndpointRateLimits({
      action: "mfa-verify",
      request,
      identifier,
      corsHeaders,
      nowMs,
    });
    if (!rl.allowed) return rl.response;

    return authJson({ ok: true }, 200, request);
  }

  // 7. Session Refresh
  if (action === "refresh") {
    const rl = await enforceAuthEndpointRateLimits({
      action: "refresh",
      request,
      corsHeaders,
      nowMs,
    });
    if (!rl.allowed) return rl.response;

    const sb = await createServerAuthClient();
    if (!sb) {
      return authJson({ ok: false, error: "Session refresh unavailable." }, 401, request);
    }
    const { data, error } = await sb.auth.refreshSession({
      refresh_token: body.refreshToken,
    });
    if (error || !data.session || !data.user) {
      return authJson({ ok: false, error: "Session expired. Please sign in again." }, 401, request);
    }

    const maintenanceSettings = await getMaintenanceSettings();
    const isRefreshAdmin = await verifyUserHasAdminRole(data.user.id);
    if (maintenanceSettings.maintenance_enabled && !isRefreshAdmin) {
      await revokeTransientNonAdminSession(data.user.id, data.session.access_token, "global");
      return buildMaintenanceAuthBlockedResponse(maintenanceSettings, request);
    }

    return authJson(
      {
        ok: true,
        session: {
          access_token: data.session.access_token,
          refresh_token: data.session.refresh_token,
          expires_in: data.session.expires_in,
          ...(data.session.expires_at !== undefined ? { expires_at: data.session.expires_at } : {}),
        },
        user: { id: data.user.id, email: data.user.email ?? "" },
      },
      200,
      request,
      {
        "Set-Cookie": isRefreshAdmin
          ? createAdminBypassCookieHeader(data.user.id, request)
          : clearAdminBypassCookieHeader(request),
      },
    );
  }

  // 8. Authenticated Password Change (enforces IP rate limit + account lockout on bad currentPassword)
  const authUser = await resolveMobileBearerUser(request);
  if (!authUser) {
    return authJson({ ok: false, error: "Authentication required." }, 401, request);
  }

  const rl = await enforceAuthEndpointRateLimits({
    action: "change-password",
    request,
    identifier: authUser.email || authUser.userId,
    corsHeaders,
    nowMs,
  });
  if (!rl.allowed) return rl.response;

  if (body.currentPassword === body.newPassword) {
    return authJson(
      { ok: false, error: "New password must be different from your current password." },
      400,
      request,
    );
  }

  let userEmail = normalizeEmailForSecurity(authUser.email);
  if (!userEmail) {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: prof } = await supabaseAdmin
      .from("profiles")
      .select("email")
      .eq("id", authUser.userId)
      .maybeSingle();
    userEmail = normalizeEmailForSecurity(prof?.email);
  }
  if (!userEmail) {
    return authJson({ ok: false, error: "Could not verify account email." }, 400, request);
  }

  const preLockout = await checkAccountLockout({ email: userEmail, nowMs });
  if (preLockout.isLocked) {
    return buildAccountLockedResponse(preLockout, corsHeaders);
  }

  const sb = await createServerAuthClient();
  if (!sb) {
    const { executeLocalAuth } = await import("@/integrations/supabase/local-store.server");
    const updateRes = executeLocalAuth(
      "updateUser",
      { password: body.newPassword, current_password: body.currentPassword },
      authUser.token,
    );
    if (updateRes.error) {
      const state = await recordFailedLoginAttempt({
        email: userEmail,
        userId: authUser.userId,
        ip: rl.clientIp,
        request,
        reason: "change_password_invalid_current",
        nowMs,
      });
      if (state.isLocked) return buildAccountLockedResponse(state, corsHeaders);
      return authJson({ ok: false, error: "Current password is incorrect." }, 401, request);
    }
    await resetAccountLockout({ email: userEmail, userId: authUser.userId });
    invalidateMobileAuthCacheForUser(authUser.userId);
    invalidateAuthCacheForUser(authUser.userId);
    logSecurityEvent({
      event: "auth.password_changed",
      severity: "info",
      request,
      ipOverride: rl.clientIp,
      userId: authUser.userId,
      identifier: userEmail,
      statusCode: 200,
    });
    return authJson({ ok: true, message: "Password updated. Other active sessions were signed out." }, 200, request);
  }

  const verifyRes = await sb.auth.signInWithPassword({
    email: userEmail,
    password: body.currentPassword,
  });
  if (verifyRes.error || !verifyRes.data.user || verifyRes.data.user.id !== authUser.userId) {
    const userMeta = await lookupUserSecurityMetaByEmail(userEmail);
    const state = await recordFailedLoginAttempt({
      email: userEmail,
      userId: authUser.userId,
      ip: rl.clientIp,
      request,
      isAdminAccount: userMeta.isAdmin,
      reason: "change_password_invalid_current",
      nowMs,
    });
    if (state.isLocked) return buildAccountLockedResponse(state, corsHeaders);
    return authJson({ ok: false, error: "Current password is incorrect." }, 401, request);
  }

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const updateRes = await supabaseAdmin.auth.admin.updateUserById(authUser.userId, {
    password: body.newPassword,
  });
  if (updateRes.error) {
    return authJson({ ok: false, error: "Could not update password. Please try again." }, 400, request);
  }

  await supabaseAdmin.auth.admin.signOut(authUser.token, "others").catch(() => {});
  await resetAccountLockout({ email: userEmail, userId: authUser.userId });
  invalidateMobileAuthCacheForUser(authUser.userId);
  invalidateAuthCacheForUser(authUser.userId);
  logSecurityEvent({
    event: "auth.password_changed",
    severity: "info",
    request,
    ipOverride: rl.clientIp,
    userId: authUser.userId,
    identifier: userEmail,
    statusCode: 200,
  });

  return authJson(
    { ok: true, message: "Password updated. Other active sessions were signed out." },
    200,
    request,
  );
}

export const Route = createFileRoute("/api/auth")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) =>
        new Response(null, {
          status: 204,
          headers: buildStrictCorsHeaders(request, ["POST", "OPTIONS"]),
        }),
      POST: async ({ request }) => handleWebAuthRequest(request),
    },
  },
});
