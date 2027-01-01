import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { CheckCircle2, Clock, Film, Gift, ShieldAlert, Wrench } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { AuthShell } from "@/components/ms/AuthShell";
import { DeviceLimitBlockedCard } from "@/components/ms/MyDevicesPanel";
import { PasswordInput } from "@/components/ms/PasswordInput";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuth } from "@/hooks/use-auth";
import {
  clearPendingAuthIntent,
  isSessionUsable,
  readPendingAuthIntent,
  sanitizeAuthRedirect,
  sanitizeMovieIntentId,
  sanitizeMovieIntentTitle,
  savePendingAuthIntent,
  withAuthTimeout,
  type PendingAuthIntent,
} from "@/lib/auth-guard";
import { normaliseUgPhone } from "@/lib/subscription-rules";
import { normalizeReferralCode } from "@/lib/referral-rules";
import { claimReferralAtSignupFn, validateReferralCodeFn } from "@/lib/referrals.functions";
import { registerOrVerifyDeviceFn, removeMyDeviceFn } from "@/lib/devices.functions";
import { markPromoOnboardingPendingFn } from "@/lib/promo.functions";
import type { PublicDeviceItem } from "@/lib/devices.server";
import {
  getOrCreateWebDeviceId,
  getWebDeviceInfo,
  readPendingReferralCode,
  savePendingReferralCode,
} from "@/lib/web-device-id";
import { queueWhatsAppInviteAfterSignup } from "@/lib/whatsapp-community";

export const Route = createFileRoute("/auth")({
  validateSearch: (
    s: Record<string, unknown>,
  ): {
    redirect?: string | undefined;
    mode?: string | undefined;
    ref?: string | undefined;
    movie?: string | undefined;
    title?: string | undefined;
  } => {
    const ref = typeof s["ref"] === "string" ? normalizeReferralCode(s["ref"]) : "";
    return {
      redirect: sanitizeAuthRedirect(s["redirect"]),
      mode: s["mode"] === "register" || Boolean(ref) ? "register" : undefined,
      ref: ref || undefined,
      movie: sanitizeMovieIntentId(s["movie"]),
      title: sanitizeMovieIntentTitle(s["title"]),
    };
  },
  head: () => ({
    meta: [
      { title: "Login or Register — MovieStream" },
      { name: "description", content: "Sign in to MovieStream or create your free account to start watching." },
      { property: "og:title", content: "Login or Register — MovieStream" },
      { property: "og:description", content: "Sign in or create your MovieStream account." },
    ],
  }),
  component: AuthPage,
});

function AuthPage() {
  const search = Route.useSearch();
  const router = useRouter();
  const { session, user, loading, isAdmin, isAdminLoading } = useAuth();
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [lockoutEndsAtMs, setLockoutEndsAtMs] = useState<number | null>(null);
  const [lockoutRemainingSec, setLockoutRemainingSec] = useState<number>(0);
  const [unconfirmedEmail, setUnconfirmedEmail] = useState<string | null>(null);
  const [resending, setResending] = useState(false);
  const [maintenanceActive, setMaintenanceActive] = useState(false);
  const [whatsappOptIn, setWhatsappOptIn] = useState(false);
  const [acceptedTerms, setAcceptedTerms] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let active = true;
    const loadStatus = async () => {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 3_000);
      try {
        const res = await fetch("/api/maintenance/status", {
          method: "GET",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: ctrl.signal,
        });
        if (!res.ok || !active) return;
        const json = (await res.json()) as { maintenance_enabled?: boolean };
        if (active && typeof json.maintenance_enabled === "boolean") {
          setMaintenanceActive(json.maintenance_enabled);
        }
      } catch {
        // ignore transient network errors
      } finally {
        window.clearTimeout(timer);
      }
    };
    void loadStatus();
    const onFocus = () => void loadStatus();
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Live 1-second countdown whenever an account lockout or rate-limit cooldown is active
  useEffect(() => {
    if (!lockoutEndsAtMs) {
      setLockoutRemainingSec(0);
      return;
    }
    const update = () => {
      const rem = Math.max(0, Math.ceil((lockoutEndsAtMs - Date.now()) / 1000));
      setLockoutRemainingSec(rem);
      if (rem <= 0) {
        setLockoutEndsAtMs(null);
      }
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [lockoutEndsAtMs]);

  const formatCountdown = (seconds: number): string => {
    const s = Math.max(1, Math.ceil(seconds));
    if (s < 60) return `${s} ${s === 1 ? "second" : "seconds"}`;
    const mins = Math.floor(s / 60);
    const rem = s % 60;
    return rem === 0 ? `${mins} ${mins === 1 ? "minute" : "minutes"}` : `${mins}m ${rem}s`;
  };

  // Synchronous submission & redirect guards prevent duplicate login requests or redirect loops
  const submitLockRef = useRef(false);
  const redirectedRef = useRef(false);

  // Referral code state (SSR-safe initial value; sync sessionStorage after mount to avoid hydration mismatches)
  const [referralCodeInput, setReferralCodeInput] = useState<string>(() => search.ref || "");
  const [referralHint, setReferralHint] = useState<string | null>(null);
  const [storedIntent, setStoredIntent] = useState<PendingAuthIntent | null>(null);

  // 3-Device limit state when a 4th device is blocked on login
  const [deviceBlocked, setDeviceBlocked] = useState<{
    message: string;
    maxDevices: number;
    devices: PublicDeviceItem[];
  } | null>(null);
  const [removingDeviceId, setRemovingDeviceId] = useState<string | null>(null);
  const [checkingDeviceGate, setCheckingDeviceGate] = useState(false);

  const validateRefFn = useServerFn(validateReferralCodeFn);
  const claimRefFn = useServerFn(claimReferralAtSignupFn);
  const registerDeviceFn = useServerFn(registerOrVerifyDeviceFn);
  const removeDeviceFn = useServerFn(removeMyDeviceFn);
  const markPromoPendingFn = useServerFn(markPromoOnboardingPendingFn);

  // Preserve intended movie/destination across URL search params and sessionStorage
  const dest = sanitizeAuthRedirect(search.redirect) ?? storedIntent?.redirect ?? "/";
  const intentTitle = search.title ?? storedIntent?.title;
  const intentMovieId = search.movie ?? storedIntent?.movieId;

  useEffect(() => {
    if (search.redirect) {
      savePendingAuthIntent({
        redirect: search.redirect,
        movieId: search.movie,
        title: search.title,
      });
    } else {
      setStoredIntent(readPendingAuthIntent());
    }
  }, [search.redirect, search.movie, search.title]);

  useEffect(() => {
    if (search.ref) {
      setReferralCodeInput(search.ref);
      savePendingReferralCode(search.ref);
    } else {
      const pending = readPendingReferralCode();
      if (pending) setReferralCodeInput((prev) => prev || pending);
    }
  }, [search.ref]);

  useEffect(() => {
    const clean = normalizeReferralCode(referralCodeInput);
    if (clean.length < 4) {
      setReferralHint(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      validateRefFn({ data: { code: clean } })
        .then((res) => {
          if (cancelled) return;
          if (res.valid) {
            setReferralHint(
              res.referrerHint
                ? `Valid invite code from ${res.referrerHint}`
                : "Valid Movie Room referral code",
            );
          } else {
            setReferralHint(null);
          }
        })
        .catch(() => {});
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [referralCodeInput, validateRefFn]);

  const navigateToDestination = useCallback(
    async (targetHref: string) => {
      if (redirectedRef.current) return;
      redirectedRef.current = true;
      clearPendingAuthIntent();
      let safeTarget = sanitizeAuthRedirect(targetHref) ?? "/";

      try {
        const maintCtrl = new AbortController();
        const maintTimer = window.setTimeout(() => maintCtrl.abort(), 2_500);
        const statusRes = await fetch("/api/maintenance/status", {
          method: "GET",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: maintCtrl.signal,
        })
          .catch(() => null)
          .finally(() => window.clearTimeout(maintTimer));
        const statusJson = statusRes?.ok
          ? ((await statusRes.json().catch(() => null)) as { maintenance_enabled?: boolean } | null)
          : null;

        if (statusJson?.maintenance_enabled) {
          const { data: sessionData } = await supabase.auth.getSession();
          const activeSession = sessionData.session;
          const uid = activeSession?.user?.id ?? null;
          let verifiedAdmin = false;
          if (uid) {
            const { data: adminFlag } = await supabase.rpc("has_role", {
              _user_id: uid,
              _role: "admin",
            });
            verifiedAdmin = adminFlag === true;
          }

          if (!verifiedAdmin) {
            await supabase.auth.signOut({ scope: "local" }).catch(() => {});
            toast.info(
              "Movie Stream is currently undergoing maintenance. Regular user sign-in is disabled until maintenance is complete.",
            );
            await router.navigate({ to: "/maintenance", replace: true });
            return;
          }

          if (activeSession?.access_token) {
            await fetch("/api/maintenance/admin-session", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${activeSession.access_token}`,
              },
              body: JSON.stringify({}),
            }).catch(() => {});
          }
          if (safeTarget === "/") {
            safeTarget = "/admin";
          }
        }
      } catch {
        // Proceed with standard navigation if status check fails transiently
      }

      try {
        await router.navigate({ href: safeTarget, replace: true });
      } catch {
        redirectedRef.current = false;
        await router.navigate({ to: "/", replace: true });
      }
    },
    [router],
  );

  // Only auto-redirect when the user holds a genuinely valid, unexpired session (prevents loops)
  useEffect(() => {
    if (
      !loading &&
      !isAdminLoading &&
      user &&
      isSessionUsable(session) &&
      (!maintenanceActive || isAdmin) &&
      !deviceBlocked &&
      !checkingDeviceGate &&
      !busy &&
      !submitLockRef.current
    ) {
      void navigateToDestination(dest);
    }
  }, [
    user,
    session,
    loading,
    isAdminLoading,
    isAdmin,
    maintenanceActive,
    dest,
    navigateToDestination,
    deviceBlocked,
    checkingDeviceGate,
    busy,
  ]);

  async function enforceWebDeviceRegistration(): Promise<boolean> {
    setCheckingDeviceGate(true);
    try {
      const deviceId = await getOrCreateWebDeviceId();
      const info = getWebDeviceInfo();
      const res = await withAuthTimeout(
        registerDeviceFn({
          data: {
            deviceId,
            deviceName: info.deviceName,
            deviceType: info.deviceType,
            platform: "web",
          },
        }),
        5000,
        null,
      );
      // Do not freeze login if device registration times out transiently
      if (!res || res.allowed) {
        setDeviceBlocked(null);
        return true;
      }
      if (res.code === "DEVICE_BLOCKED") {
        await supabase.auth.signOut({ scope: "local" }).catch(() => {});
        setFormError(res.message);
        toast.error(res.message);
        return false;
      }
      setDeviceBlocked({
        message: res.message,
        maxDevices: res.maxDevices,
        devices: res.devices,
      });
      return false;
    } catch {
      // Do not lock out users on transient network errors
      return true;
    } finally {
      setCheckingDeviceGate(false);
    }
  }

  async function onRemoveBlockedDevice(deviceRecordId: string) {
    setRemovingDeviceId(deviceRecordId);
    try {
      await removeDeviceFn({
        data: { deviceRecordId, action: "remove" },
      });
      toast.success("Device removed. Connecting this device…");
      const allowed = await enforceWebDeviceRegistration();
      if (allowed) {
        toast.success("Welcome back!");
        await navigateToDestination(dest);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not remove device.");
    } finally {
      setRemovingDeviceId(null);
    }
  }

  async function onCancelDeviceLimit() {
    setDeviceBlocked(null);
    await supabase.auth.signOut({ scope: "local" }).catch(() => {});
  }

  async function onResendConfirmation(email: string) {
    if (resending) return;
    setResending(true);
    try {
      const res = await fetch("/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resend-verification", email }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        message?: string;
        retryAfterSeconds?: number;
      };
      if (!res.ok) {
        const msg = json.error || "Could not resend confirmation email. Please try again.";
        if (res.status === 429 && json.retryAfterSeconds) {
          setLockoutEndsAtMs(Date.now() + json.retryAfterSeconds * 1000);
        }
        toast.error(msg);
        setFormError(msg);
        return;
      }
      toast.success(json.message || `Confirmation link resent to ${email}`);
      setSentTo(email);
    } catch {
      toast.error("Could not resend confirmation email. Please try again.");
    } finally {
      setResending(false);
    }
  }

  async function establishSupabaseSession(tokens: {
    access_token: string;
    refresh_token: string;
  }): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await withAuthTimeout(
        supabase.auth.setSession({
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token,
        }),
        10_000,
        {
          data: { session: null, user: null },
          error: { message: "Session setup timed out" },
        } as Awaited<ReturnType<typeof supabase.auth.setSession>>,
      );
      if (!res.error) return true;
      if (attempt === 0) {
        await new Promise((r) => window.setTimeout(r, 400));
      }
    }
    return false;
  }

  async function onLogin(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitLockRef.current || busy) return;
    submitLockRef.current = true;
    setFormError(null);
    setLockoutEndsAtMs(null);
    setUnconfirmedEmail(null);
    const f = new FormData(e.currentTarget);
    const email = String(f.get("email")).trim();
    const password = String(f.get("password"));
    setBusy(true);
    setCheckingDeviceGate(true);
    try {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 30_000);
      let res: Response;
      try {
        res = await fetch("/api/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "login", email, password }),
          signal: ctrl.signal,
        });
      } finally {
        window.clearTimeout(timer);
      }
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        code?: string;
        retryAfterSeconds?: number;
        remainingSeconds?: number;
        lockedUntil?: string;
        session?: { access_token: string; refresh_token: string };
      };

      if (!res.ok || !json.session) {
        if (res.status === 429) {
          const retrySec = Number(json.remainingSeconds ?? json.retryAfterSeconds ?? 0);
          if (json.lockedUntil) {
            const parsedMs = Date.parse(json.lockedUntil);
            if (Number.isFinite(parsedMs) && parsedMs > Date.now()) {
              setLockoutEndsAtMs(parsedMs);
            } else if (retrySec > 0) {
              setLockoutEndsAtMs(Date.now() + retrySec * 1000);
            }
          } else if (retrySec > 0) {
            setLockoutEndsAtMs(Date.now() + retrySec * 1000);
          }
        }
        const msg =
          json.error ||
          (res.status >= 500
            ? "The sign-in service is temporarily unavailable or slow to respond. Please try again in a moment."
            : "Invalid email or password. Please check your credentials and try again.");
        if (
          email.includes("@") &&
          (json.code === "EMAIL_NOT_CONFIRMED" ||
            /confirm\s+your\s+email|email\s+not\s+confirmed|verify\s+your\s+email/i.test(msg))
        ) {
          setUnconfirmedEmail(email);
        }
        setFormError(msg);
        toast.error(msg);
        return;
      }

      const established = await establishSupabaseSession(json.session);
      if (!established) {
        const msg = "Could not establish your session. Please try signing in again.";
        setFormError(msg);
        toast.error(msg);
        return;
      }

      const allowed = await enforceWebDeviceRegistration();
      if (allowed) {
        toast.success("Welcome back!");
        await navigateToDestination(dest);
      }
    } catch (err) {
      const isAbort = err instanceof Error && err.name === "AbortError";
      const msg = isAbort
        ? "Sign-in timed out while contacting the authentication server. Please try again."
        : err instanceof Error
          ? err.message
          : "Could not reach authentication server.";
      setFormError(msg);
      toast.error(msg);
    } finally {
      submitLockRef.current = false;
      setCheckingDeviceGate(false);
      setBusy(false);
    }
  }

  async function onRegister(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitLockRef.current || busy) return;
    setFormError(null);
    setLockoutEndsAtMs(null);
    setUnconfirmedEmail(null);
    const f = new FormData(e.currentTarget);
    const full_name = String(f.get("name")).trim();
    const email = String(f.get("email")).trim();
    const phone = normaliseUgPhone(String(f.get("phone")));
    const password = String(f.get("password"));
    const cleanRef = normalizeReferralCode(referralCodeInput);
    const fail = (m: string) => {
      setFormError(m);
      toast.error(m);
    };
    if (full_name.length < 2) return fail("Please enter your full name");
    if (!phone) return fail("Enter a valid Ugandan phone number, e.g. 0772 123456");
    if (password.length < 8) return fail("Password must be at least 8 characters");
    if (password !== String(f.get("confirm"))) return fail("Passwords don't match");
    if (!whatsappOptIn) {
      return fail("Please opt in to receive WhatsApp messages from MovieStream to continue");
    }
    if (!acceptedTerms) {
      return fail("Please agree to the Terms and Conditions to create an account");
    }

    submitLockRef.current = true;
    setBusy(true);
    setCheckingDeviceGate(true);
    try {
      if (cleanRef) savePendingReferralCode(cleanRef);
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 30_000);
      let res: Response;
      try {
        res = await fetch("/api/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "signup",
            email,
            password,
            fullName: full_name,
            phone,
            whatsappOptIn: true,
            acceptedTerms: true,
            ...(cleanRef ? { referralCode: cleanRef } : {}),
          }),
          signal: ctrl.signal,
        });
      } finally {
        window.clearTimeout(timer);
      }
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        retryAfterSeconds?: number;
        needsEmailConfirmation?: boolean;
        session?: { access_token: string; refresh_token: string } | null;
        user?: { id: string; email: string } | null;
      };

      if (!res.ok) {
        if (res.status === 429 && json.retryAfterSeconds) {
          setLockoutEndsAtMs(Date.now() + json.retryAfterSeconds * 1000);
        }
        fail(
          json.error ||
            (res.status >= 500
              ? "The sign-up service is temporarily unavailable or slow to respond. Please try again in a moment."
              : "Unable to create account. Please verify your details and try again."),
        );
        return;
      }

      if (json.session) {
        const established = await establishSupabaseSession(json.session);
        if (!established) {
          fail("Account created, but we could not start your session. Please sign in.");
          return;
        }
        if (cleanRef) {
          await claimRefFn({ data: { referralCode: cleanRef, phone } }).catch(() => {});
          savePendingReferralCode(null);
        }
        // Queue the optional welcome promo popup after registration (never auto-applies any code)
        await markPromoPendingFn().catch(() => {});
        const allowed = await enforceWebDeviceRegistration();
        if (allowed) {
          // Trigger the post-signup WhatsApp Community invitation immediately after account creation
          queueWhatsAppInviteAfterSignup(json.user?.id);
          toast.success("Account created! Welcome to MovieStream.");
          await navigateToDestination(dest);
        }
      } else {
        setSentTo(email);
      }
    } catch (err) {
      const isAbort = err instanceof Error && err.name === "AbortError";
      fail(
        isAbort
          ? "Registration timed out while contacting the authentication server. Please try again."
          : err instanceof Error
            ? err.message
            : "Could not reach authentication server.",
      );
    } finally {
      submitLockRef.current = false;
      setCheckingDeviceGate(false);
      setBusy(false);
    }
  }

  if (deviceBlocked) {
    return (
      <AuthShell>
        <DeviceLimitBlockedCard
          message={deviceBlocked.message}
          devices={deviceBlocked.devices}
          maxDevices={deviceBlocked.maxDevices}
          busyDeviceId={removingDeviceId}
          onRemoveDevice={onRemoveBlockedDevice}
          onCancel={onCancelDeviceLimit}
        />
      </AuthShell>
    );
  }

  if (sentTo)
    return (
      <AuthShell>
        <div className="space-y-4 text-center">
          <h1 className="text-3xl sm:text-4xl">Check your email</h1>
          <p className="text-sm text-muted-foreground sm:text-base">
            We sent a confirmation link to <span className="break-all text-foreground">{sentTo}</span>. Click it to activate your account.
          </p>
          <div className="flex flex-col justify-center gap-2 sm:flex-row sm:flex-wrap">
            <Button variant="secondary" disabled={resending} onClick={() => onResendConfirmation(sentTo)}>
              {resending ? "Resending…" : "Resend confirmation email"}
            </Button>
            <Button variant="ghost" onClick={() => setSentTo(null)}>
              Back to login
            </Button>
          </div>
        </div>
      </AuthShell>
    );

  return (
    <AuthShell>
      {maintenanceActive && (
        <div
          role="status"
          className="mb-4 flex items-start gap-2.5 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-3 text-xs text-foreground sm:text-sm"
        >
          <Wrench className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="space-y-0.5">
            <p className="font-semibold text-warning">Scheduled Maintenance Active</p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Regular user login and new registrations are paused until maintenance is complete.
              Administrators may continue signing in below.
            </p>
          </div>
        </div>
      )}

      {(intentTitle || (dest.startsWith("/watch/") && intentMovieId)) && (
        <div className="mb-4 flex items-center gap-2.5 rounded-xl border border-primary/30 bg-primary/10 px-3.5 py-2.5 text-xs text-foreground sm:text-sm">
          <Film className="size-4 shrink-0 text-primary" />
          <span className="truncate">
            Sign in to continue watching{" "}
            {intentTitle ? <strong className="font-semibold">{intentTitle}</strong> : "your selected title"}
          </span>
        </div>
      )}

      <Tabs
        defaultValue={search.mode === "register" ? "register" : "login"}
        onValueChange={() => {
          setFormError(null);
          setLockoutEndsAtMs(null);
          setUnconfirmedEmail(null);
        }}
      >
        <TabsList className="mb-6 grid w-full grid-cols-2">
          <TabsTrigger value="login">Login</TabsTrigger>
          <TabsTrigger value="register">Register</TabsTrigger>
        </TabsList>

        {formError && (
          <div
            role="alert"
            className="mb-4 space-y-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3.5 text-sm text-destructive"
          >
            <div className="flex items-start gap-2.5">
              {lockoutRemainingSec > 0 && (
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
              )}
              <div className="space-y-1.5">
                <p>{formError}</p>
                {lockoutRemainingSec > 0 && (
                  <p className="flex items-center gap-1.5 text-xs font-medium text-destructive/90">
                    <Clock className="size-3.5 shrink-0" />
                    <span>Try again in {formatCountdown(lockoutRemainingSec)}.</span>
                  </p>
                )}
              </div>
            </div>
            {unconfirmedEmail && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={resending}
                onClick={() => onResendConfirmation(unconfirmedEmail)}
              >
                {resending ? "Resending…" : "Resend confirmation link"}
              </Button>
            )}
          </div>
        )}

        <TabsContent value="login">
          <form onSubmit={onLogin} className="space-y-4" suppressHydrationWarning>
            <div className="space-y-1.5">
              <Label htmlFor="l-email">Email address</Label>
              <Input id="l-email" name="email" type="email" required autoComplete="email" className="h-11 bg-background" />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="l-pass">Password</Label>
                <Link to="/forgot-password" className="text-xs text-primary hover:underline">
                  Forgot password?
                </Link>
              </div>
              <PasswordInput id="l-pass" name="password" required autoComplete="current-password" />
            </div>
            <Button type="submit" variant="hero" size="xl" className="w-full" disabled={busy}>
              {busy ? "Signing in…" : "Login"}
            </Button>
          </form>
        </TabsContent>
        <TabsContent value="register">
          <form onSubmit={onRegister} className="space-y-4" suppressHydrationWarning>
            <div className="space-y-1.5">
              <Label htmlFor="r-name">Full name</Label>
              <Input id="r-name" name="name" required autoComplete="name" className="h-11 bg-background" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="r-email">Email address</Label>
              <Input id="r-email" name="email" type="email" required autoComplete="email" className="h-11 bg-background" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="r-phone">Phone number</Label>
              <Input
                id="r-phone"
                name="phone"
                type="tel"
                required
                placeholder="0772 123456"
                autoComplete="tel"
                className="h-11 bg-background"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="r-ref" className="flex items-center gap-1.5">
                <Gift className="size-3.5 text-primary" /> Referral code (optional)
              </Label>
              <Input
                id="r-ref"
                name="referral_code"
                value={referralCodeInput}
                onChange={(e) => setReferralCodeInput(normalizeReferralCode(e.target.value))}
                placeholder="e.g. YUSY2026"
                maxLength={16}
                className="h-11 bg-background font-mono uppercase tracking-wider"
              />
              {referralHint && (
                <p className="flex items-center gap-1.5 text-xs text-success">
                  <CheckCircle2 className="size-3.5" /> {referralHint}
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="r-pass">Password</Label>
              <PasswordInput id="r-pass" name="password" required minLength={8} autoComplete="new-password" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="r-confirm">Confirm password</Label>
              <PasswordInput id="r-confirm" name="confirm" required minLength={8} autoComplete="new-password" />
            </div>
            <div className="space-y-3 rounded-xl border border-border/70 bg-background/60 p-3.5">
              <div className="flex items-start gap-2.5">
                <Checkbox
                  id="r-whatsapp-opt-in"
                  checked={whatsappOptIn}
                  onCheckedChange={(checked) => {
                    const next = checked === true;
                    setWhatsappOptIn(next);
                    if (next) setFormError(null);
                  }}
                  aria-required="true"
                  className="mt-0.5"
                />
                <Label
                  htmlFor="r-whatsapp-opt-in"
                  className="cursor-pointer text-xs leading-relaxed font-normal text-foreground/90"
                >
                  I agree to opt in and receive WhatsApp messages from MovieStream (welcome messages, account updates, and support).{" "}
                  <span className="text-primary" aria-hidden="true">*</span>
                </Label>
              </div>
              <div className="flex items-start gap-2.5">
                <Checkbox
                  id="r-accept-terms"
                  checked={acceptedTerms}
                  onCheckedChange={(checked) => {
                    const next = checked === true;
                    setAcceptedTerms(next);
                    if (next) setFormError(null);
                  }}
                  aria-required="true"
                  className="mt-0.5"
                />
                <Label
                  htmlFor="r-accept-terms"
                  className="cursor-pointer text-xs leading-relaxed font-normal text-foreground/90"
                >
                  I agree to the{" "}
                  <Link
                    to="/terms"
                    onClick={(e) => e.stopPropagation()}
                    className="font-medium text-primary underline-offset-4 hover:underline"
                  >
                    Terms and Conditions
                  </Link>{" "}
                  and{" "}
                  <Link
                    to="/privacy"
                    onClick={(e) => e.stopPropagation()}
                    className="font-medium text-primary underline-offset-4 hover:underline"
                  >
                    Privacy Policy
                  </Link>
                  . <span className="text-primary" aria-hidden="true">*</span>
                </Label>
              </div>
            </div>
            <Button
              type="submit"
              variant="hero"
              size="xl"
              className="w-full"
              disabled={busy || maintenanceActive}
            >
              {maintenanceActive
                ? "Registration Paused During Maintenance"
                : busy
                  ? "Creating account…"
                  : "Create account"}
            </Button>
          </form>
        </TabsContent>
      </Tabs>
    </AuthShell>
  );
}
