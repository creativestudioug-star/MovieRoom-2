import { createFileRoute } from "@tanstack/react-router";
import {
  buildPhoneLookupCandidates,
  createServerAuthClient,
  invalidateMobileAuthCacheForToken,
  invalidateMobileAuthCacheForUser,
  mobileJson,
  mobileOptions,
  resolveMobileBearerUser,
} from "@/lib/mobile-auth.server";
import { invalidateAuthCacheForUser } from "@/integrations/supabase/auth-middleware";
import { resolveTrustedEmailSiteOrigin } from "@/lib/env.server";
import { buildStrictCorsHeaders } from "@/lib/http-security.server";
import { getClientIpAddress } from "@/lib/rate-limit.server";
import {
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
  getMaintenanceSettings,
  verifyUserHasAdminRole,
} from "@/lib/maintenance.server";
import { MobileAuthBodySchema, parseStrictJsonBody } from "@/lib/validation.server";

const GENERIC_LOGIN_ERROR = "Invalid email, phone number, or password.";
const GENERIC_RESET_MESSAGE =
  "If an account exists for that email or phone number, a password reset link has been sent.";
const GENERIC_RESEND_MESSAGE =
  "If an unconfirmed account exists for that email, a confirmation link has been sent.";
const GENERIC_SIGNUP_CONFIRM_MESSAGE =
  "If this email is eligible, a confirmation link has been sent. Check your inbox or sign in if you already have an account.";

type AuthPayload = {
  action?:
    | "login"
    | "signup"
    | "refresh"
    | "forgot-password"
    | "resend-verification"
    | "verify-otp"
    | "change-password"
    | "logout";
  identifier?: string;
  email?: string;
  password?: string;
  currentPassword?: string;
  newPassword?: string;
  fullName?: string;
  phone?: string;
  token?: string;
  type?: "email" | "signup" | "recovery" | "magiclink" | "email_change";
  refreshToken?: string;
  referralCode?: string;
  deviceId?: string;
  deviceName?: string;
  deviceType?: string;
};

function resolveRequestDeviceMeta(request: Request, body: AuthPayload) {
  const deviceId = (body.deviceId || request.headers.get("x-device-id") || "").trim();
  const resolvedIp = getClientIpAddress(request);
  return {
    deviceId,
    deviceName: body.deviceName?.trim() || null,
    deviceType: body.deviceType?.trim() || "Android",
    userAgent: request.headers.get("user-agent") ?? null,
    ipAddress: resolvedIp !== "unknown" ? resolvedIp : null,
  };
}

async function resolveEmailFromIdentifier(identifier: string): Promise<string | null> {
  const trimmed = identifier.trim();
  if (!trimmed) return null;
  if (trimmed.includes("@")) return normalizeEmailForSecurity(trimmed);

  const candidates = buildPhoneLookupCandidates(trimmed);
  if (candidates.length === 0) return null;

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data } = await supabaseAdmin
    .from("profiles")
    .select("email, phone")
    .in("phone", candidates)
    .limit(2);

  if (!Array.isArray(data) || data.length !== 1) return null;
  return data[0]?.email ? normalizeEmailForSecurity(data[0].email) : null;
}

async function fetchProfileSummary(userId: string) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data } = await supabaseAdmin
    .from("profiles")
    .select("full_name, phone, avatar_url")
    .eq("id", userId)
    .maybeSingle();
  return data;
}

export const Route = createFileRoute("/api/mobile/auth")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => mobileOptions(request),
      POST: async ({ request }) => {
        const parsed = await parseStrictJsonBody(request, MobileAuthBodySchema);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data as AuthPayload;
        const action = parsed.data.action;

        const corsHeaders = buildStrictCorsHeaders(request, ["POST", "OPTIONS"]);

        // Enforce unified adaptive IP + per-account rate limits for every protected auth action
        let clientIp = getClientIpAddress(request);
        if (action !== "logout") {
          const idForLimit =
            action === "login" || action === "forgot-password"
              ? body.identifier || body.email || ""
              : body.email || "";
          const limitCheck = await enforceAuthEndpointRateLimits({
            action,
            request,
            identifier: idForLimit,
            corsHeaders,
          });
          if (!limitCheck.allowed) return limitCheck.response;
          clientIp = limitCheck.clientIp;
        }

        // Pre-check atomic account lockout on login before touching Supabase
        const rawLoginId = (body.identifier || body.email || "").trim();
        let resolvedLoginEmail: string | null = null;
        let loginTrackingKey = normalizeEmailForSecurity(rawLoginId);
        let loginUserMeta: { userId: string | null; isAdmin: boolean } = {
          userId: null,
          isAdmin: false,
        };

        if (action === "login") {
          resolvedLoginEmail = await resolveEmailFromIdentifier(rawLoginId);
          loginTrackingKey = normalizeEmailForSecurity(resolvedLoginEmail || rawLoginId);
          if (loginTrackingKey) {
            loginUserMeta = await lookupUserSecurityMetaByEmail(loginTrackingKey);
            const preLockout = await checkAccountLockout({ email: loginTrackingKey });
            if (preLockout.isLocked) {
              logSecurityEvent({
                event: loginUserMeta.isAdmin ? "auth.admin_login_lockout" : "auth.login_lockout",
                severity: loginUserMeta.isAdmin ? "critical" : "high",
                request,
                ipOverride: clientIp,
                userId: loginUserMeta.userId,
                identifier: loginTrackingKey,
                statusCode: 429,
                reason: "login_attempted_during_active_lockout",
                details: {
                  failedAttempts: preLockout.failedAttempts,
                  lockoutLevel: preLockout.lockoutLevel,
                  lockedUntil: preLockout.lockedUntil,
                  remainingSeconds: preLockout.remainingSeconds,
                  isAdminTarget: loginUserMeta.isAdmin,
                },
              });
              return buildAccountLockedResponse(preLockout, corsHeaders);
            }
          }
        }

        const recordFailedLoginAndRespond = async (reason = "invalid_credentials") => {
          if (loginTrackingKey) {
            const state = await recordFailedLoginAttempt({
              email: loginTrackingKey,
              userId: loginUserMeta.userId,
              ip: clientIp,
              request,
              isAdminAccount: loginUserMeta.isAdmin,
              reason,
            });
            if (state.isLocked) {
              return buildAccountLockedResponse(state, corsHeaders);
            }
          } else {
            logSecurityEvent({
              event: "auth.login_failed",
              severity: "warn",
              request,
              ipOverride: clientIp,
              statusCode: 401,
              reason,
            });
          }
          return mobileJson({ error: GENERIC_LOGIN_ERROR }, 401, request);
        };

        const sb = await createServerAuthClient();

        // Local dev fallback mode when remote Supabase credentials are not configured
        if (!sb) {
          const { executeLocalAuth } = await import("@/integrations/supabase/local-store.server");
          if (action === "login") {
            const email = resolvedLoginEmail;
            if (!email || !body.password) {
              return recordFailedLoginAndRespond("missing_or_unknown_identifier");
            }
            const res = executeLocalAuth("signInWithPassword", {
              email,
              password: body.password,
            });
            if (res.error) {
              return recordFailedLoginAndRespond("invalid_credentials");
            }
            const data = res.data as {
              session?: { access_token: string; refresh_token: string; expires_in?: number };
              user?: { id: string; email?: string; user_metadata?: Record<string, unknown> };
            };
            const maintenanceSettings = await getMaintenanceSettings();
            const isLocalAdmin =
              loginUserMeta.isAdmin ||
              (data.user?.id ? await verifyUserHasAdminRole(data.user.id) : false);
            if (maintenanceSettings.maintenance_enabled && !isLocalAdmin) {
              if (data.user?.id) {
                const { revokeLocalUserSessions } = await import(
                  "@/integrations/supabase/local-store.server"
                );
                revokeLocalUserSessions(data.user.id);
              }
              return buildMaintenanceAuthBlockedResponse(maintenanceSettings, request);
            }
            await resetAccountLockout({
              email: loginTrackingKey,
              userId: data.user?.id ?? null,
            });
            logSecurityEvent({
              event: "auth.login_succeeded",
              severity: "info",
              request,
              ipOverride: clientIp,
              userId: data.user?.id ?? null,
              identifier: loginTrackingKey,
              statusCode: 200,
            });
            const devMeta = resolveRequestDeviceMeta(request, body);
            if (data.user?.id && devMeta.deviceId) {
              const { registerOrVerifyDeviceServer } = await import("@/lib/devices.server");
              const devCheck = await registerOrVerifyDeviceServer({
                userId: data.user.id,
                deviceId: devMeta.deviceId,
                deviceName: devMeta.deviceName,
                deviceType: devMeta.deviceType,
                platform: "android",
                userAgent: devMeta.userAgent,
                ipAddress: devMeta.ipAddress,
              });
              if (!devCheck.allowed) {
                return mobileJson({ error: devCheck.message, ...devCheck }, 403, request);
              }
            }
            return mobileJson(
              {
                accessToken: data.session?.access_token ?? "",
                refreshToken: data.session?.refresh_token ?? "",
                expiresIn: data.session?.expires_in ?? 3600,
                user: {
                  id: data.user?.id ?? "",
                  email: data.user?.email ?? email,
                  fullName: String(data.user?.user_metadata?.["full_name"] ?? ""),
                  phone: String(data.user?.user_metadata?.["phone"] ?? ""),
                },
              },
              200,
              request,
            );
          }

          if (action === "signup") {
            const maintenanceSettings = await getMaintenanceSettings();
            if (maintenanceSettings.maintenance_enabled) {
              return buildMaintenanceAuthBlockedResponse(maintenanceSettings, request);
            }
            const email = normalizeEmailForSecurity(body.email);
            if (!email || !body.password || body.password.length < 8) {
              return mobileJson(
                { error: "Valid email and password (8+ chars) are required" },
                400,
                request,
              );
            }
            const res = executeLocalAuth("signUp", {
              email,
              password: body.password,
              data: {
                full_name: (body.fullName ?? "").trim(),
                phone: normaliseUgPhone(body.phone ?? "") ?? (body.phone ?? "").trim(),
              },
            });
            if (res.error) return mobileJson({ error: res.error.message }, 400, request);
            const data = res.data as {
              session?: { access_token: string; refresh_token: string; expires_in?: number } | null;
              user?: { id: string; email?: string; identities?: unknown[] };
            };
            if (
              !data.session &&
              (!data.user?.id ||
                (Array.isArray(data.user?.identities) && data.user.identities.length === 0))
            ) {
              return mobileJson(
                {
                  accessToken: "",
                  refreshToken: "",
                  expiresIn: 0,
                  needsEmailConfirmation: true,
                  message: GENERIC_SIGNUP_CONFIRM_MESSAGE,
                  user: {
                    id: "",
                    email,
                    fullName: (body.fullName ?? "").trim(),
                    phone: normaliseUgPhone(body.phone ?? "") ?? (body.phone ?? "").trim(),
                  },
                },
                200,
                request,
              );
            }
            if (data.user?.id) {
              const { getOrCreateUserReferralCode, registerReferralAttribution } = await import(
                "@/lib/referrals.server"
              );
              await getOrCreateUserReferralCode(data.user.id).catch(() => {});
              const { markPromoOnboardingPendingServer } = await import("@/lib/promo.server");
              await markPromoOnboardingPendingServer(data.user.id).catch(() => {});
              if (body.referralCode?.trim()) {
                await registerReferralAttribution({
                  referredUserId: data.user.id,
                  referralCode: body.referralCode,
                  referredEmail: email,
                  referredPhone: normaliseUgPhone(body.phone ?? "") ?? (body.phone ?? "").trim(),
                }).catch(() => {});
              }
              const devMeta = resolveRequestDeviceMeta(request, body);
              if (data.session && devMeta.deviceId) {
                const { registerOrVerifyDeviceServer } = await import("@/lib/devices.server");
                await registerOrVerifyDeviceServer({
                  userId: data.user.id,
                  deviceId: devMeta.deviceId,
                  deviceName: devMeta.deviceName,
                  deviceType: devMeta.deviceType,
                  platform: "android",
                  userAgent: devMeta.userAgent,
                  ipAddress: devMeta.ipAddress,
                }).catch(() => {});
              }
            }
            return mobileJson(
              {
                accessToken: data.session?.access_token ?? "",
                refreshToken: data.session?.refresh_token ?? "",
                expiresIn: data.session?.expires_in ?? 3600,
                needsEmailConfirmation: !data.session,
                user: {
                  id: data.user?.id ?? "",
                  email: data.user?.email ?? email,
                  fullName: (body.fullName ?? "").trim(),
                  phone: normaliseUgPhone(body.phone ?? "") ?? (body.phone ?? "").trim(),
                },
              },
              200,
              request,
            );
          }

          if (action === "forgot-password") {
            const email = await resolveEmailFromIdentifier(body.identifier || body.email || "");
            logSecurityEvent({
              event: "auth.password_reset_requested",
              severity: "info",
              request,
              ipOverride: clientIp,
              identifier: email || body.identifier || body.email || null,
              statusCode: 200,
            });
            if (email) {
              executeLocalAuth("resetPasswordForEmail", { email });
            }
            return mobileJson({ ok: true, message: GENERIC_RESET_MESSAGE }, 200, request);
          }

          if (action === "resend-verification") {
            return mobileJson({ ok: true, message: GENERIC_RESEND_MESSAGE }, 200, request);
          }

          if (action === "verify-otp") {
            return mobileJson(
              { error: "Invalid or expired verification code. Please try again." },
              401,
              request,
            );
          }

          if (action === "change-password") {
            const authUser = await resolveMobileBearerUser(request);
            if (!authUser) {
              return mobileJson({ error: "Authentication required" }, 401, request);
            }
            if (!body.currentPassword) {
              return mobileJson({ error: "Current password is required" }, 400, request);
            }
            if (!body.newPassword || body.newPassword.length < 8) {
              return mobileJson(
                { error: "New password must be at least 8 characters" },
                400,
                request,
              );
            }
            if (body.currentPassword === body.newPassword) {
              return mobileJson(
                { error: "New password must be different from your current password" },
                400,
                request,
              );
            }
            const userEmail = normalizeEmailForSecurity(authUser.email || authUser.userId);
            const preLock = await checkAccountLockout({ email: userEmail });
            if (preLock.isLocked) {
              return buildAccountLockedResponse(preLock, corsHeaders);
            }
            const updateRes = executeLocalAuth(
              "updateUser",
              { password: body.newPassword, current_password: body.currentPassword },
              authUser.token,
            );
            if (updateRes.error) {
              const st = await recordFailedLoginAttempt({
                email: userEmail,
                userId: authUser.userId,
                ip: clientIp,
                request,
                reason: "change_password_invalid_current",
              });
              if (st.isLocked) return buildAccountLockedResponse(st, corsHeaders);
              return mobileJson({ error: "Current password is incorrect" }, 401, request);
            }
            await resetAccountLockout({ email: userEmail, userId: authUser.userId });
            invalidateMobileAuthCacheForUser(authUser.userId);
            invalidateAuthCacheForUser(authUser.userId);
            logSecurityEvent({
              event: "auth.password_changed",
              severity: "info",
              request,
              ipOverride: clientIp,
              userId: authUser.userId,
              identifier: userEmail,
              statusCode: 200,
            });
            return mobileJson({ ok: true, message: "Your password has been updated." }, 200, request);
          }

          if (action === "logout") {
            const authUser = await resolveMobileBearerUser(request);
            if (authUser) {
              await invalidateMobileAuthCacheForToken(authUser.token);
              invalidateAuthCacheForUser(authUser.userId);
            }
            return mobileJson({ ok: true }, 200, request);
          }
          return mobileJson({ error: "Unsupported auth action" }, 400, request);
        }

        if (action === "login") {
          const email = resolvedLoginEmail;
          if (!email || !body.password) {
            return recordFailedLoginAndRespond("missing_or_unknown_identifier");
          }

          const { data, error } = await sb.auth.signInWithPassword({
            email,
            password: body.password,
          });
          if (error || !data.session || !data.user) {
            return recordFailedLoginAndRespond("invalid_credentials");
          }

          const maintenanceSettings = await getMaintenanceSettings();
          const isMobileAdmin =
            loginUserMeta.isAdmin || (await verifyUserHasAdminRole(data.user.id));
          if (maintenanceSettings.maintenance_enabled && !isMobileAdmin) {
            const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
            await supabaseAdmin.auth.admin.signOut(data.session.access_token, "global").catch(() => {});
            invalidateMobileAuthCacheForUser(data.user.id);
            invalidateAuthCacheForUser(data.user.id);
            return buildMaintenanceAuthBlockedResponse(maintenanceSettings, request);
          }

          await resetAccountLockout({
            email: loginTrackingKey || email,
            userId: data.user.id,
          });
          logSecurityEvent({
            event: "auth.login_succeeded",
            severity: "info",
            request,
            ipOverride: clientIp,
            userId: data.user.id,
            identifier: email,
            statusCode: 200,
            details: { isAdmin: loginUserMeta.isAdmin, surface: "mobile" },
          });

          // Backend-enforced 3-device limit check on login
          const devMeta = resolveRequestDeviceMeta(request, body);
          if (devMeta.deviceId) {
            const { registerOrVerifyDeviceServer } = await import("@/lib/devices.server");
            const devCheck = await registerOrVerifyDeviceServer({
              userId: data.user.id,
              deviceId: devMeta.deviceId,
              deviceName: devMeta.deviceName,
              deviceType: devMeta.deviceType,
              platform: "android",
              userAgent: devMeta.userAgent,
              ipAddress: devMeta.ipAddress,
            });
            if (!devCheck.allowed) {
              return mobileJson({ error: devCheck.message, ...devCheck }, 403, request);
            }
          }

          const profile = await fetchProfileSummary(data.user.id);

          return mobileJson(
            {
              accessToken: data.session.access_token,
              refreshToken: data.session.refresh_token,
              expiresIn: data.session.expires_in,
              user: {
                id: data.user.id,
                email: data.user.email ?? email,
                fullName:
                  profile?.full_name || String(data.user.user_metadata?.["full_name"] ?? ""),
                phone: profile?.phone || String(data.user.user_metadata?.["phone"] ?? ""),
                avatarUrl: profile?.avatar_url ?? null,
              },
            },
            200,
            request,
          );
        }

        if (action === "signup") {
          const maintenanceSettings = await getMaintenanceSettings();
          if (maintenanceSettings.maintenance_enabled) {
            return buildMaintenanceAuthBlockedResponse(maintenanceSettings, request);
          }
          const email = normalizeEmailForSecurity(body.email);
          const fullName = (body.fullName ?? "").trim();
          const rawPhone = (body.phone ?? "").trim();
          const phone = rawPhone ? (normaliseUgPhone(rawPhone) ?? rawPhone) : "";

          if (!email || !email.includes("@")) {
            return mobileJson({ error: "Enter a valid email address" }, 400, request);
          }
          if (!body.password || body.password.length < 8) {
            return mobileJson({ error: "Password must be at least 8 characters" }, 400, request);
          }

          const emailOrigin = resolveTrustedEmailSiteOrigin(request);
          const nowIso = new Date().toISOString();
          const whatsappOptIn = body.whatsappOptIn !== false;
          const acceptedTerms = body.acceptedTerms !== false;

          const { data, error } = await sb.auth.signUp({
            email,
            password: body.password,
            options: {
              ...(emailOrigin ? { emailRedirectTo: `${emailOrigin}/auth` } : {}),
              data: {
                full_name: fullName,
                phone,
                whatsapp_invite_status: whatsappOptIn ? "pending" : "opted_out",
                whatsapp_opt_in: whatsappOptIn,
                whatsapp_opt_in_at: whatsappOptIn ? nowIso : null,
                terms_accepted: acceptedTerms,
                terms_accepted_at: acceptedTerms ? nowIso : null,
              },
            },
          });

          if (error) {
            if (/already registered|already exists/i.test(error.message)) {
              return mobileJson(
                {
                  accessToken: "",
                  refreshToken: "",
                  expiresIn: 0,
                  needsEmailConfirmation: true,
                  message: GENERIC_SIGNUP_CONFIRM_MESSAGE,
                  user: { id: "", email, fullName, phone, avatarUrl: null },
                },
                200,
                request,
              );
            }
            return mobileJson(
              { error: "Unable to complete registration. Please check your details." },
              400,
              request,
            );
          }

          if (Array.isArray(data.user?.identities) && data.user.identities.length === 0) {
            return mobileJson(
              {
                accessToken: "",
                refreshToken: "",
                expiresIn: 0,
                needsEmailConfirmation: true,
                message: GENERIC_SIGNUP_CONFIRM_MESSAGE,
                user: { id: "", email, fullName, phone, avatarUrl: null },
              },
              200,
              request,
            );
          }

          if (data.user?.id) {
            const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
            await supabaseAdmin
              .from("profiles")
              .upsert(
                { id: data.user.id, email, full_name: fullName, phone },
                { onConflict: "id" },
              );

            if (phone && whatsappOptIn) {
              const { sendSignupWelcomeWhatsApp } = await import("@/lib/whatsapp-welcome.server");
              await sendSignupWelcomeWhatsApp({
                userId: data.user.id,
                phone,
                fullName,
              }).catch(() => {});
            }

            const { getOrCreateUserReferralCode, registerReferralAttribution } = await import(
              "@/lib/referrals.server"
            );
            await getOrCreateUserReferralCode(data.user.id).catch(() => {});
            const { markPromoOnboardingPendingServer } = await import("@/lib/promo.server");
            await markPromoOnboardingPendingServer(data.user.id).catch(() => {});
            if (body.referralCode?.trim()) {
              await registerReferralAttribution({
                referredUserId: data.user.id,
                referralCode: body.referralCode,
                referredEmail: email,
                referredPhone: phone,
              }).catch(() => {});
            }

            const devMeta = resolveRequestDeviceMeta(request, body);
            if (data.session && devMeta.deviceId) {
              const { registerOrVerifyDeviceServer } = await import("@/lib/devices.server");
              await registerOrVerifyDeviceServer({
                userId: data.user.id,
                deviceId: devMeta.deviceId,
                deviceName: devMeta.deviceName,
                deviceType: devMeta.deviceType,
                platform: "android",
                userAgent: devMeta.userAgent,
                ipAddress: devMeta.ipAddress,
              }).catch(() => {});
            }
          }

          return mobileJson(
            {
              accessToken: data.session?.access_token ?? "",
              refreshToken: data.session?.refresh_token ?? "",
              expiresIn: data.session?.expires_in ?? 0,
              needsEmailConfirmation: !data.session,
              user: {
                id: data.user?.id ?? "",
                email,
                fullName,
                phone,
                avatarUrl: null,
              },
            },
            200,
            request,
          );
        }

        if (action === "refresh") {
          if (!body.refreshToken) {
            return mobileJson({ error: "Missing refreshToken" }, 400, request);
          }
          const { data, error } = await sb.auth.refreshSession({
            refresh_token: body.refreshToken,
          });
          if (error) {
            const errStatus = typeof (error as { status?: unknown }).status === "number"
              ? (error as { status: number }).status
              : 0;
            const errMsg = (error.message ?? "").toLowerCase();
            const isInvalidToken =
              errStatus === 400 ||
              errStatus === 401 ||
              errStatus === 403 ||
              /invalid|expired|revoked|not found|already used|refresh token/.test(errMsg);
            if (!isInvalidToken) {
              return mobileJson(
                { error: "Authentication service temporarily unavailable. Please try again." },
                503,
                request,
              );
            }
            return mobileJson({ error: "Session expired" }, 401, request);
          }
          if (!data.session || !data.user) {
            return mobileJson({ error: "Session expired" }, 401, request);
          }
          const maintenanceSettings = await getMaintenanceSettings();
          if (maintenanceSettings.maintenance_enabled) {
            const isRefreshAdmin = await verifyUserHasAdminRole(data.user.id);
            if (!isRefreshAdmin) {
              const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
              await supabaseAdmin.auth.admin
                .signOut(data.session.access_token, "global")
                .catch(() => {});
              invalidateMobileAuthCacheForUser(data.user.id);
              invalidateAuthCacheForUser(data.user.id);
              return buildMaintenanceAuthBlockedResponse(maintenanceSettings, request);
            }
          }
          const devMeta = resolveRequestDeviceMeta(request, body);
          if (devMeta.deviceId) {
            const { verifyActiveDeviceSessionServer } = await import("@/lib/devices.server");
            const check = await verifyActiveDeviceSessionServer({
              userId: data.user.id,
              deviceId: devMeta.deviceId,
            });
            if (!check.valid) {
              return mobileJson(
                {
                  error: check.message ?? "Device session revoked. Please sign in again.",
                  code: check.reason === "blocked" ? "DEVICE_BLOCKED" : "DEVICE_REVOKED",
                },
                403,
                request,
              );
            }
          }
          const profile = await fetchProfileSummary(data.user.id);
          return mobileJson(
            {
              accessToken: data.session.access_token,
              refreshToken: data.session.refresh_token,
              expiresIn: data.session.expires_in,
              user: {
                id: data.user.id,
                email: data.user.email ?? "",
                fullName:
                  profile?.full_name || String(data.user.user_metadata?.["full_name"] ?? ""),
                phone: profile?.phone || String(data.user.user_metadata?.["phone"] ?? ""),
                avatarUrl: profile?.avatar_url ?? null,
              },
            },
            200,
            request,
          );
        }

        if (action === "forgot-password") {
          const email = await resolveEmailFromIdentifier(body.identifier || body.email || "");
          logSecurityEvent({
            event: "auth.password_reset_requested",
            severity: "info",
            request,
            ipOverride: clientIp,
            identifier: email || body.identifier || body.email || null,
            statusCode: 200,
          });
          if (email) {
            const origin = resolveTrustedEmailSiteOrigin(request);
            if (origin) {
              await sb.auth
                .resetPasswordForEmail(email, {
                  redirectTo: `${origin}/reset-password`,
                })
                .catch(() => {});
            }
          }
          return mobileJson({ ok: true, message: GENERIC_RESET_MESSAGE }, 200, request);
        }

        if (action === "resend-verification") {
          const email = normalizeEmailForSecurity(body.email);
          const origin = resolveTrustedEmailSiteOrigin(request);
          if (origin) {
            await sb.auth
              .resend({
                type: "signup",
                email,
                options: { emailRedirectTo: `${origin}/auth` },
              })
              .catch(() => {});
          }
          return mobileJson({ ok: true, message: GENERIC_RESEND_MESSAGE }, 200, request);
        }

        if (action === "verify-otp") {
          const email = normalizeEmailForSecurity(body.email);
          const preLockout = await checkAccountLockout({ email });
          if (preLockout.isLocked) {
            return buildAccountLockedResponse(preLockout, corsHeaders);
          }

          const { data, error } = await sb.auth.verifyOtp({
            email,
            token: body.token ?? "",
            type: body.type ?? "email",
          });
          if (error) {
            logSecurityEvent({
              event: "auth.otp_failed",
              severity: "warn",
              request,
              ipOverride: clientIp,
              identifier: email,
              statusCode: 401,
              reason: "invalid_or_expired_otp",
            });
            return mobileJson(
              { error: "Invalid or expired verification code. Please try again." },
              401,
              request,
            );
          }

          const maintenanceSettings = await getMaintenanceSettings();
          if (maintenanceSettings.maintenance_enabled) {
            const isOtpAdmin = data.user?.id ? await verifyUserHasAdminRole(data.user.id) : false;
            if (!isOtpAdmin) {
              if (data.session?.access_token) {
                const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
                await supabaseAdmin.auth.admin
                  .signOut(data.session.access_token, "global")
                  .catch(() => {});
              }
              if (data.user?.id) {
                invalidateMobileAuthCacheForUser(data.user.id);
                invalidateAuthCacheForUser(data.user.id);
              }
              return buildMaintenanceAuthBlockedResponse(maintenanceSettings, request);
            }
          }

          await resetAccountLockout({ email, userId: data.user?.id ?? null });
          const profile = data.user?.id ? await fetchProfileSummary(data.user.id) : null;
          return mobileJson(
            {
              ok: true,
              accessToken: data.session?.access_token ?? "",
              refreshToken: data.session?.refresh_token ?? "",
              expiresIn: data.session?.expires_in ?? 0,
              user: data.user
                ? {
                    id: data.user.id,
                    email: data.user.email ?? email,
                    fullName:
                      profile?.full_name || String(data.user.user_metadata?.["full_name"] ?? ""),
                    phone: profile?.phone || String(data.user.user_metadata?.["phone"] ?? ""),
                    avatarUrl: profile?.avatar_url ?? null,
                  }
                : null,
            },
            200,
            request,
          );
        }

        if (action === "change-password") {
          const authUser = await resolveMobileBearerUser(request);
          if (!authUser) {
            return mobileJson({ error: "Authentication required" }, 401, request);
          }
          const currentPassword = body.currentPassword ?? "";
          const newPassword = body.newPassword ?? "";
          if (!currentPassword) {
            return mobileJson({ error: "Current password is required" }, 400, request);
          }
          if (newPassword.length < 8) {
            return mobileJson(
              { error: "New password must be at least 8 characters" },
              400,
              request,
            );
          }
          if (currentPassword === newPassword) {
            return mobileJson(
              { error: "New password must be different from your current password" },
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
            return mobileJson({ error: "Could not verify account email" }, 400, request);
          }

          const preLockout = await checkAccountLockout({ email: userEmail });
          if (preLockout.isLocked) {
            return buildAccountLockedResponse(preLockout, corsHeaders);
          }

          // Re-authenticate with current password before allowing password change
          const verifyRes = await sb.auth.signInWithPassword({
            email: userEmail,
            password: currentPassword,
          });
          if (verifyRes.error || !verifyRes.data.user || verifyRes.data.user.id !== authUser.userId) {
            const userMeta = await lookupUserSecurityMetaByEmail(userEmail);
            const st = await recordFailedLoginAttempt({
              email: userEmail,
              userId: authUser.userId,
              ip: clientIp,
              request,
              isAdminAccount: userMeta.isAdmin,
              reason: "change_password_invalid_current",
            });
            if (st.isLocked) return buildAccountLockedResponse(st, corsHeaders);
            return mobileJson({ error: "Current password is incorrect" }, 401, request);
          }

          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          const updateRes = await supabaseAdmin.auth.admin.updateUserById(authUser.userId, {
            password: newPassword,
          });
          if (updateRes.error) {
            return mobileJson({ error: "Could not update password. Please try again." }, 400, request);
          }

          // Revoke other active sessions and flush server verification caches on password change
          await supabaseAdmin.auth.admin.signOut(authUser.token, "others").catch(() => {});
          await resetAccountLockout({ email: userEmail, userId: authUser.userId });
          invalidateMobileAuthCacheForUser(authUser.userId);
          invalidateAuthCacheForUser(authUser.userId);
          logSecurityEvent({
            event: "auth.password_changed",
            severity: "info",
            request,
            ipOverride: clientIp,
            userId: authUser.userId,
            identifier: userEmail,
            statusCode: 200,
          });

          return mobileJson(
            { ok: true, message: "Your password has been updated." },
            200,
            request,
          );
        }

        if (action === "logout") {
          const authUser = await resolveMobileBearerUser(request);
          if (authUser) {
            const devMeta = resolveRequestDeviceMeta(request, body);
            if (devMeta.deviceId) {
              const { revokeCurrentDeviceOnLogout } = await import("@/lib/devices.server");
              await revokeCurrentDeviceOnLogout(authUser.userId, devMeta.deviceId).catch(() => {});
            }
            const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
            await supabaseAdmin.auth.admin.signOut(authUser.token, "local").catch(() => {});
            await invalidateMobileAuthCacheForToken(authUser.token);
            invalidateAuthCacheForUser(authUser.userId);
          }
          return mobileJson({ ok: true }, 200, request);
        }

        return mobileJson({ error: "Unsupported auth action" }, 400, request);
      },
    },
  },
});
