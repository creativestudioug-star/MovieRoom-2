import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, Check, Copy, KeyRound, Mail, RotateCcw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import {
  completeAdminMfaRecoveryFn,
  recordAdminMfaChangeFn,
  requestAdminMfaRecoveryFn,
} from "@/lib/admin.functions";
import {
  buildUniqueAuthenticatorName,
  checkMfaVerifyRateLimit,
  isSafeQrDataUri,
  reportFailedMfaAttempt,
  type TotpFactorSummary,
} from "./AdminAuthenticatorManager";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Props = {
  hasVerifiedMfa: boolean;
  hasRecentEmailOtp?: boolean;
  mfaPolicyEnforced?: boolean;
  adminEmail?: string;
  onVerified: () => Promise<void> | void;
  title?: string;
  description?: string;
};

function maskEmailHint(email?: string): string {
  const trimmed = (email ?? "").trim();
  const at = trimmed.indexOf("@");
  if (at <= 0) return "your admin email";
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

function hasRecoveryQueryParam(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return new URLSearchParams(window.location.search).get("mfa_recovery") === "1";
  } catch {
    return false;
  }
}

export function AdminMfaGate({
  hasVerifiedMfa,
  hasRecentEmailOtp = false,
  mfaPolicyEnforced = false,
  adminEmail,
  onVerified,
  title = "Admin Verification Required",
  description,
}: Props) {
  const initialRecover = hasVerifiedMfa && (hasRecoveryQueryParam() || hasRecentEmailOtp);
  const [mode, setMode] = useState<"challenge" | "enroll" | "recover">(
    !hasVerifiedMfa ? "enroll" : initialRecover ? "recover" : "challenge",
  );
  const [verifiedFactors, setVerifiedFactors] = useState<TotpFactorSummary[]>([]);
  const [factorId, setFactorId] = useState<string | null>(null);
  const [enrolledName, setEnrolledName] = useState<string>("MovieStream Admin Authenticator");
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [code, setCode] = useState("");
  const [recoveryEmailHint, setRecoveryEmailHint] = useState<string>(() =>
    maskEmailHint(adminEmail),
  );
  const [recoveryEmailSent, setRecoveryEmailSent] = useState(false);
  const [recoveryOtpCode, setRecoveryOtpCode] = useState("");
  const [recoveredJustNow, setRecoveredJustNow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (mode === "recover") return;

    let active = true;
    async function init() {
      setError(null);
      const res = await supabase.auth.mfa.listFactors();
      if (!active) return;

      const allTotp: TotpFactorSummary[] = (res.data?.totp ?? []).map((f) => ({
        id: f.id,
        friendly_name: f.friendly_name,
        status: f.status === "verified" ? "verified" : "unverified",
        created_at: f.created_at,
        updated_at: f.updated_at,
      }));
      const verified = allTotp.filter((f) => f.status === "verified");

      if (mode === "challenge") {
        if (verified.length > 0) {
          setVerifiedFactors(verified);
          setFactorId((prev) =>
            prev && verified.some((f) => f.id === prev) ? prev : verified[0]!.id,
          );
        } else {
          setVerifiedFactors([]);
          setMode("enroll");
        }
        return;
      }

      // Clean up stale unverified TOTP factors so duplicate friendly_name never blocks setup
      for (const stale of allTotp.filter((f) => f.status !== "verified")) {
        await supabase.auth.mfa.unenroll({ factorId: stale.id }).catch(() => {});
      }
      if (!active) return;

      const uniqueName = buildUniqueAuthenticatorName(
        verified.map((f) => f.friendly_name),
        "MovieStream Admin Authenticator",
      );
      const enrollRes = await supabase.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: uniqueName,
      });
      if (!active) return;
      if (enrollRes.error || !enrollRes.data) {
        setError(enrollRes.error?.message ?? "Unable to start authenticator enrollment.");
        return;
      }
      setEnrolledName(uniqueName);
      setFactorId(enrollRes.data.id);
      setQrCode(enrollRes.data.totp.qr_code);
      setSecret(enrollRes.data.totp.secret);
    }
    void init();
    return () => {
      active = false;
    };
  }, [mode]);

  async function handleCopySecret() {
    if (!secret || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(secret);
      setCopiedSecret(true);
      toast.success("Manual setup key copied.");
      setTimeout(() => setCopiedSecret(false), 2000);
    } catch {
      toast.error("Could not copy setup key.");
    }
  }

  async function handleSendRecoveryEmail() {
    setBusy(true);
    setError(null);
    try {
      const res = await requestAdminMfaRecoveryFn();
      if (res.maskedEmail) {
        setRecoveryEmailHint(res.maskedEmail);
      }
      setRecoveryEmailSent(true);
      toast.success(`Verification email sent to ${res.maskedEmail || recoveryEmailHint}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not send recovery email.";
      setError(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  }

  async function finishRecoveryReset(payload: { mode: "otp" | "email_link"; code?: string }) {
    setBusy(true);
    setError(null);
    try {
      await completeAdminMfaRecoveryFn({ data: payload });
      // Strip ?mfa_recovery=1 from the URL cleanly
      if (typeof window !== "undefined") {
        const url = new URL(window.location.href);
        if (url.searchParams.has("mfa_recovery")) {
          url.searchParams.delete("mfa_recovery");
          window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
        }
      }
      await supabase.auth.refreshSession();
      setVerifiedFactors([]);
      setFactorId(null);
      setRecoveryOtpCode("");
      setRecoveredJustNow(true);
      toast.success("Old authenticator removed. Set up your new authenticator app below.");
      setMode("enroll");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not reset authenticator app.";
      setError(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyRecoveryOtp(e: FormEvent) {
    e.preventDefault();
    const clean = recoveryOtpCode.replace(/[^0-9]/g, "");
    if (clean.length < 6 || clean.length > 8) {
      setError("Enter the verification code sent to your email.");
      return;
    }
    await finishRecoveryReset({ mode: "otp", code: clean });
  }

  async function handleVerify(e: FormEvent) {
    e.preventDefault();
    const cleanCode = code.replace(/\s+/g, "");
    if (!factorId || cleanCode.length !== 6) {
      setError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      await checkMfaVerifyRateLimit(accessToken);

      const challengeRes = await supabase.auth.mfa.challenge({ factorId });
      if (challengeRes.error || !challengeRes.data) {
        throw new Error(challengeRes.error?.message ?? "Could not start verification challenge.");
      }
      const verifyRes = await supabase.auth.mfa.verify({
        factorId,
        challengeId: challengeRes.data.id,
        code: cleanCode,
      });
      if (verifyRes.error) {
        reportFailedMfaAttempt(accessToken);
        throw new Error(verifyRes.error.message || "Invalid verification code.");
      }

      // Refresh session so the newly elevated AAL2 JWT is sent on subsequent server function calls
      const refreshed = await supabase.auth.refreshSession();
      const freshToken =
        refreshed.data?.session?.access_token ??
        verifyRes.data?.access_token ??
        accessToken;

      const unlockRes = await fetch("/api/admin/panel-lock", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          ...(freshToken ? { Authorization: `Bearer ${freshToken}` } : {}),
        },
        body: JSON.stringify({ action: "unlock" }),
      });
      if (!unlockRes.ok) {
        const body = (await unlockRes.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || "Could not unlock admin panel. Please try again.");
      }

      if (mode === "enroll") {
        setQrCode(null);
        setSecret(null);
        await recordAdminMfaChangeFn({
          data: {
            action: "enrolled",
            factorId,
            friendlyName: enrolledName,
          },
        }).catch(() => {});
      }

      toast.success("Admin two-factor verification complete.");
      await onVerified();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Verification failed.";
      setError(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  }

  if (mode === "recover") {
    return (
      <div className="mx-auto my-10 max-w-md rounded-2xl border border-border bg-surface p-6 shadow-lg">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <Mail className="size-5" />
          </div>
          <div>
            <h2 className="text-xl font-semibold">Recover Admin Access</h2>
            <p className="text-xs text-muted-foreground">
              Verify your admin email ({recoveryEmailHint}) to reset your lost authenticator app
              and pair a new device.
            </p>
          </div>
        </div>

        {hasRecentEmailOtp ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-success/40 bg-success/10 p-3.5 text-xs text-foreground">
              <p className="font-semibold text-success">Email verification confirmed</p>
              <p className="mt-1 text-muted-foreground">
                Your recent email login link is verified. Click below to remove your lost
                authenticator app and set up a new one immediately.
              </p>
            </div>
            {error && <p className="text-xs text-destructive">{error}</p>}
            <Button
              type="button"
              variant="hero"
              className="w-full"
              disabled={busy}
              onClick={() => void finishRecoveryReset({ mode: "email_link" })}
            >
              <RotateCcw className="mr-1.5 size-4" />
              {busy ? "Resetting Authenticator…" : "Reset Lost Authenticator & Set Up New App"}
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="rounded-xl border border-border bg-background p-3.5 text-xs text-muted-foreground">
              <p>
                We will send a one-time verification email to{" "}
                <span className="font-medium text-foreground">{recoveryEmailHint}</span>. You can
                either click the verification link in the email or enter the code from the email
                below.
              </p>
            </div>

            <Button
              type="button"
              variant={recoveryEmailSent ? "secondary" : "hero"}
              className="w-full"
              disabled={busy}
              onClick={() => void handleSendRecoveryEmail()}
            >
              <Mail className="mr-1.5 size-4" />
              {busy
                ? "Sending email…"
                : recoveryEmailSent
                  ? "Resend Verification Email"
                  : "Send Verification Email"}
            </Button>

            {recoveryEmailSent && (
              <form onSubmit={handleVerifyRecoveryOtp} className="space-y-3 border-t border-border pt-4">
                <div className="space-y-1.5">
                  <Label htmlFor="admin-mfa-recovery-otp">
                    Verification code from email (if shown)
                  </Label>
                  <Input
                    id="admin-mfa-recovery-otp"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={8}
                    placeholder="Enter 6-digit code"
                    value={recoveryOtpCode}
                    onChange={(e) => setRecoveryOtpCode(e.target.value.replace(/[^0-9]/g, ""))}
                    className="h-11 bg-background text-center font-mono text-lg tracking-[0.25em]"
                  />
                </div>
                <Button
                  type="submit"
                  variant="hero"
                  className="w-full"
                  disabled={busy || recoveryOtpCode.length < 6}
                >
                  {busy ? "Verifying…" : "Verify Code & Reset Authenticator"}
                </Button>
                <p className="text-center text-[11px] text-muted-foreground">
                  Received a login link instead of a code? Just click the link in your email and
                  you&apos;ll be brought right back here to complete the reset.
                </p>
              </form>
            )}

            {error && <p className="text-xs text-destructive">{error}</p>}
          </div>
        )}

        <div className="mt-4 border-t border-border pt-3 text-center">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setError(null);
              setMode("challenge");
            }}
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" />
            Back to authenticator code
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto my-10 max-w-md rounded-2xl border border-border bg-surface p-6 shadow-lg">
      <div className="mb-4 flex items-center gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
          {mode === "challenge" ? (
            <KeyRound className="size-5" />
          ) : (
            <ShieldCheck className="size-5" />
          )}
        </div>
        <div>
          <h2 className="text-xl font-semibold">
            {recoveredJustNow ? "Set Up New Authenticator App" : title}
          </h2>
          <p className="text-xs text-muted-foreground">
            {description ??
              (mode === "challenge"
                ? "Enter the 6-digit code from your authenticator app to unlock admin access."
                : "Scan the QR code with Google Authenticator, 1Password, or Authy, then enter the 6-digit code.")}
          </p>
        </div>
      </div>

      {mode === "challenge" && verifiedFactors.length > 1 && (
        <div className="mb-4 space-y-1.5">
          <Label htmlFor="admin-mfa-factor-select">Authenticator app</Label>
          <select
            id="admin-mfa-factor-select"
            value={factorId ?? ""}
            onChange={(e) => {
              setFactorId(e.target.value);
              setError(null);
            }}
            className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          >
            {verifiedFactors.map((factor, idx) => (
              <option key={factor.id} value={factor.id}>
                {factor.friendly_name || `Authenticator App ${idx + 1}`}
              </option>
            ))}
          </select>
        </div>
      )}

      {mode === "enroll" && isSafeQrDataUri(qrCode) && qrCode && (
        <div className="mb-4 flex flex-col items-center gap-3 rounded-xl border border-border bg-background p-4">
          <img
            src={qrCode}
            alt="Admin Authenticator QR code"
            className="size-44 rounded-lg bg-white p-2"
          />
          {secret && (
            <div className="w-full text-center">
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
                Manual setup key
              </p>
              <div className="mt-1 flex items-center justify-center gap-2">
                <p className="select-all break-all font-mono text-xs text-foreground">{secret}</p>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-7 shrink-0"
                  onClick={() => void handleCopySecret()}
                  title="Copy setup key"
                  aria-label="Copy setup key"
                >
                  {copiedSecret ? (
                    <Check className="size-3.5 text-success" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      <form onSubmit={handleVerify} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="admin-mfa-code">6-digit authentication code</Label>
          <Input
            id="admin-mfa-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            placeholder="000000"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, ""))}
            className="h-11 bg-background text-center font-mono text-lg tracking-[0.35em]"
          />
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
        <Button type="submit" variant="hero" className="w-full" disabled={busy || !factorId}>
          {busy ? "Verifying…" : mode === "enroll" ? "Enable 2FA & Continue" : "Verify & Continue"}
        </Button>
      </form>

      {mode === "challenge" && (
        <div className="mt-4 border-t border-border pt-3 text-center">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setError(null);
              setMode("recover");
            }}
            className="text-xs font-medium text-primary hover:underline"
          >
            Lost your authenticator app? Reset via email
          </button>
        </div>
      )}

      {mode === "enroll" && recoveredJustNow && !mfaPolicyEnforced && (
        <div className="mt-4 border-t border-border pt-3 text-center">
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              if (factorId) {
                await supabase.auth.mfa.unenroll({ factorId }).catch(() => {});
              }
              await onVerified();
            }}
            className="text-xs text-muted-foreground hover:text-foreground hover:underline"
          >
            Continue to Admin Dashboard (set up authenticator later)
          </button>
        </div>
      )}
    </div>
  );
}
