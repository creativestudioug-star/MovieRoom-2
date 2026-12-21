import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  Check,
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { recordAdminMfaChangeFn } from "@/lib/admin.functions";
import { formatDateTime } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export type TotpFactorSummary = {
  id: string;
  friendly_name?: string;
  status: "verified" | "unverified";
  created_at?: string;
  updated_at?: string;
};

/**
 * Strictly validates that an authenticator QR image URI is a safe SVG or PNG data URI.
 */
export function isSafeQrDataUri(uri: string | null | undefined): boolean {
  if (typeof uri !== "string") return false;
  const trimmed = uri.trim();
  return (
    trimmed.startsWith("data:image/svg+xml") || trimmed.startsWith("data:image/png;base64,")
  );
}

/**
 * Generates a unique TOTP friendly name that will not collide with any existing factor
 * (Supabase GoTrue rejects duplicate friendly_name values per user).
 */
export function buildUniqueAuthenticatorName(
  existingNames: Array<string | null | undefined>,
  preferred?: string,
): string {
  const taken = new Set(
    existingNames
      .map((n) => (typeof n === "string" ? n.trim().toLowerCase() : ""))
      .filter(Boolean),
  );
  const rawBase = (preferred ?? "").trim().replace(/\s+/g, " ").slice(0, 56);
  const base = rawBase || "MovieStream Admin Authenticator";
  if (!taken.has(base.toLowerCase())) return base;

  for (let i = 2; i <= 50; i++) {
    const candidate = `${base} (${i})`.slice(0, 64);
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base.slice(0, 48)} ${Date.now().toString().slice(-4)}`;
}

/**
 * Checks the `/api/auth` MFA rate-limit guard before submitting a TOTP verification code.
 */
export async function checkMfaVerifyRateLimit(accessToken: string | undefined): Promise<void> {
  if (!accessToken) return;
  const guardRes = await fetch("/api/auth", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ action: "mfa-verify-check" }),
  });
  if (guardRes.status === 429) {
    const guardJson = (await guardRes.json().catch(() => ({}))) as {
      error?: string;
      retryAfterSeconds?: number;
    };
    const mins = guardJson.retryAfterSeconds ? Math.ceil(guardJson.retryAfterSeconds / 60) : null;
    throw new Error(
      (guardJson.error || "Too many verification attempts. Please try again later.") +
        (mins ? ` Try again in ${mins} minute${mins === 1 ? "" : "s"}.` : ""),
    );
  }
}

export function reportFailedMfaAttempt(accessToken: string | undefined): void {
  if (!accessToken) return;
  void fetch("/api/auth", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ action: "mfa-verify-check", failed: true }),
  }).catch(() => {});
}

type Props = {
  mfaPolicyEnforced?: boolean;
  onChanged?: () => Promise<void> | void;
  startInEnroll?: boolean;
};

export function AdminAuthenticatorManager({
  mfaPolicyEnforced = false,
  onChanged,
  startInEnroll = false,
}: Props) {
  const [factors, setFactors] = useState<TotpFactorSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<"list" | "name" | "verify">(startInEnroll ? "name" : "list");
  const [deviceLabel, setDeviceLabel] = useState("");
  const [pendingFactorId, setPendingFactorId] = useState<string | null>(null);
  const [pendingFriendlyName, setPendingFriendlyName] = useState<string>("");
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pendingFactorRef = useRef<string | null>(null);
  pendingFactorRef.current = pendingFactorId;

  const verifiedFactors = factors.filter((f) => f.status === "verified");
  const unverifiedFactors = factors.filter((f) => f.status !== "verified");

  const loadFactors = useCallback(async (): Promise<TotpFactorSummary[]> => {
    setLoading(true);
    setError(null);
    try {
      const res = await supabase.auth.mfa.listFactors();
      if (res.error) {
        setError(res.error.message || "Could not load authenticator apps.");
        return [];
      }
      const list: TotpFactorSummary[] = (res.data?.totp ?? []).map((f) => ({
        id: f.id,
        friendly_name: f.friendly_name,
        status: f.status === "verified" ? "verified" : "unverified",
        created_at: f.created_at,
        updated_at: f.updated_at,
      }));
      setFactors(list);
      return list;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load authenticator apps.");
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFactors().then((list) => {
      if (startInEnroll) {
        const names = list.map((f) => f.friendly_name);
        setDeviceLabel(buildUniqueAuthenticatorName(names));
      }
    });
  }, [loadFactors, startInEnroll]);

  // Clean up any abandoned unverified enrollment when the dialog unmounts
  useEffect(() => {
    return () => {
      const danglingId = pendingFactorRef.current;
      if (danglingId) {
        void supabase.auth.mfa.unenroll({ factorId: danglingId }).catch(() => {});
      }
    };
  }, []);

  const clearPendingState = useCallback(() => {
    setPendingFactorId(null);
    setPendingFriendlyName("");
    setQrCode(null);
    setSecret(null);
    setCode("");
    setCopiedSecret(false);
  }, []);

  const handleOpenAddFlow = useCallback(() => {
    setError(null);
    setConfirmRemoveId(null);
    const existingNames = factors.map((f) => f.friendly_name);
    const defaultSuggestion =
      verifiedFactors.length === 0
        ? "MovieStream Admin Authenticator"
        : `Admin Authenticator ${verifiedFactors.length + 1}`;
    setDeviceLabel(buildUniqueAuthenticatorName(existingNames, defaultSuggestion));
    setView("name");
  }, [factors, verifiedFactors.length]);

  const handleCancelEnrollment = useCallback(async () => {
    const dangling = pendingFactorId;
    clearPendingState();
    setError(null);
    setView("list");
    if (dangling) {
      await supabase.auth.mfa.unenroll({ factorId: dangling }).catch(() => {});
      await loadFactors();
    }
  }, [pendingFactorId, clearPendingState, loadFactors]);

  async function handleStartEnrollment(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // Remove stale unverified factors first so they do not exhaust Supabase's factor limit
      for (const stale of unverifiedFactors) {
        await supabase.auth.mfa.unenroll({ factorId: stale.id }).catch(() => {});
      }

      const freshRes = await supabase.auth.mfa.listFactors();
      const existingNames = (freshRes.data?.totp ?? []).map((f) => f.friendly_name);
      const uniqueName = buildUniqueAuthenticatorName(existingNames, deviceLabel);

      const enrollRes = await supabase.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: uniqueName,
      });

      if (enrollRes.error || !enrollRes.data) {
        throw new Error(
          enrollRes.error?.message ||
            "Unable to start authenticator setup. Make sure your admin session is verified.",
        );
      }

      setPendingFactorId(enrollRes.data.id);
      setPendingFriendlyName(uniqueName);
      setQrCode(enrollRes.data.totp.qr_code);
      setSecret(enrollRes.data.totp.secret);
      setCode("");
      setView("verify");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not generate authenticator QR code.";
      setError(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyNewAuthenticator(e: FormEvent) {
    e.preventDefault();
    const cleanCode = code.replace(/\s+/g, "");
    if (!pendingFactorId || cleanCode.length !== 6) {
      setError("Enter the 6-digit code from your new authenticator app.");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      await checkMfaVerifyRateLimit(accessToken);

      const challengeRes = await supabase.auth.mfa.challenge({ factorId: pendingFactorId });
      if (challengeRes.error || !challengeRes.data) {
        throw new Error(challengeRes.error?.message ?? "Could not start verification challenge.");
      }

      const verifyRes = await supabase.auth.mfa.verify({
        factorId: pendingFactorId,
        challengeId: challengeRes.data.id,
        code: cleanCode,
      });

      if (verifyRes.error) {
        reportFailedMfaAttempt(accessToken);
        throw new Error(verifyRes.error.message || "Invalid 6-digit verification code.");
      }

      const enrolledId = pendingFactorId;
      const enrolledName = pendingFriendlyName;

      // Clear secret/QR immediately after verification succeeds
      clearPendingState();

      // Refresh JWT to AAL2 before recording the server audit event
      await supabase.auth.refreshSession();
      await recordAdminMfaChangeFn({
        data: {
          action: "enrolled",
          factorId: enrolledId,
          friendlyName: enrolledName,
        },
      }).catch(() => {});

      toast.success(`"${enrolledName}" added as an admin authenticator.`);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("ms-admin-mfa-changed"));
      }
      await loadFactors();
      setView("list");
      await onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Verification failed.";
      setError(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveFactor(factor: TotpFactorSummary) {
    if (mfaPolicyEnforced && verifiedFactors.length <= 1) {
      toast.error("Add another authenticator app first before removing your only active one.");
      return;
    }

    setRemovingId(factor.id);
    setError(null);
    try {
      const res = await supabase.auth.mfa.unenroll({ factorId: factor.id });
      if (res.error) {
        throw new Error(res.error.message || "Could not remove authenticator app.");
      }

      await recordAdminMfaChangeFn({
        data: {
          action: "removed",
          factorId: factor.id,
          friendlyName: factor.friendly_name || "Authenticator App",
        },
      }).catch(() => {});

      await supabase.auth.refreshSession();
      setConfirmRemoveId(null);
      toast.success(`Removed "${factor.friendly_name || "Authenticator App"}".`);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("ms-admin-mfa-changed"));
      }
      await loadFactors();
      await onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not remove authenticator app.";
      setError(msg);
      toast.error(msg);
    } finally {
      setRemovingId(null);
    }
  }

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

  return (
    <div className="space-y-5 p-6">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <ShieldCheck className="size-5" />
          </div>
          <div>
            <h2 className="text-lg font-semibold leading-tight">Admin Authenticator Apps</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Add backup authenticator apps anytime or remove old devices.
            </p>
          </div>
        </div>
        {view === "list" && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => void loadFactors()}
            disabled={loading}
            title="Refresh authenticator list"
            aria-label="Refresh authenticator list"
          >
            <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
          </Button>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {view === "list" && (
        <div className="space-y-4">
          {loading ? (
            <div className="rounded-xl border border-border bg-surface p-6 text-center text-xs text-muted-foreground">
              Loading your authenticator apps…
            </div>
          ) : verifiedFactors.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-surface p-5 text-center">
              <KeyRound className="mx-auto mb-2 size-6 text-muted-foreground" />
              <p className="text-sm font-medium">No authenticator app configured yet</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Set up Google Authenticator, 1Password, or Authy to protect admin access.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {verifiedFactors.map((factor) => {
                const isOnlyAndEnforced = mfaPolicyEnforced && verifiedFactors.length <= 1;
                const isConfirming = confirmRemoveId === factor.id;
                const isRemoving = removingId === factor.id;
                return (
                  <div
                    key={factor.id}
                    className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface p-3.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <Smartphone className="mt-0.5 size-4 shrink-0 text-primary" />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">
                            {factor.friendly_name || "Authenticator App"}
                          </span>
                          <Badge
                            variant="secondary"
                            className="bg-success/15 text-[10px] text-success"
                          >
                            Active
                          </Badge>
                        </div>
                        {factor.created_at && (
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            Added {formatDateTime(factor.created_at)}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center justify-end gap-1.5">
                      {isConfirming ? (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            disabled={isRemoving}
                            onClick={() => void handleRemoveFactor(factor)}
                          >
                            {isRemoving ? "Removing…" : "Confirm"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isRemoving}
                            onClick={() => setConfirmRemoveId(null)}
                          >
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="text-muted-foreground hover:text-destructive"
                          disabled={isOnlyAndEnforced || Boolean(removingId)}
                          title={
                            isOnlyAndEnforced
                              ? "Add another authenticator app first before removing your only active one."
                              : "Remove this authenticator app"
                          }
                          onClick={() => setConfirmRemoveId(factor.id)}
                        >
                          <Trash2 className="mr-1 size-3.5" />
                          Remove
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}

              {mfaPolicyEnforced && verifiedFactors.length === 1 && (
                <p className="text-[11px] text-muted-foreground">
                  Admin 2FA is enforced. Add another authenticator app before removing this one.
                </p>
              )}
              {!mfaPolicyEnforced && confirmRemoveId && verifiedFactors.length === 1 && (
                <p className="text-[11px] text-warning">
                  Removing your last authenticator app will turn off 2FA until you add a new one.
                </p>
              )}
            </div>
          )}

          <Button
            type="button"
            variant="hero"
            className="w-full"
            disabled={loading}
            onClick={handleOpenAddFlow}
          >
            <Plus className="mr-1.5 size-4" />
            {verifiedFactors.length > 0
              ? "Add Another Authenticator App"
              : "Set Up Authenticator App"}
          </Button>
        </div>
      )}

      {view === "name" && (
        <form onSubmit={handleStartEnrollment} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="new-auth-label">Authenticator label</Label>
            <Input
              id="new-auth-label"
              maxLength={64}
              placeholder="e.g. Backup iPhone, Work 1Password, Authy"
              value={deviceLabel}
              onChange={(e) => setDeviceLabel(e.target.value)}
              className="h-10 bg-background"
              autoFocus
            />
            <p className="text-[11px] text-muted-foreground">
              Give this app a recognizable name so you can pick it when signing in or remove it
              later.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" variant="hero" className="flex-1" disabled={busy}>
              {busy ? "Generating QR…" : "Generate QR Code"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setError(null);
                setView("list");
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      {view === "verify" && (
        <div className="space-y-4">
          <div className="rounded-xl border border-border bg-surface p-4 text-center">
            <p className="text-xs font-medium text-foreground">{pendingFriendlyName}</p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Scan this QR code with Google Authenticator, 1Password, Microsoft Authenticator, or
              Authy.
            </p>

            {isSafeQrDataUri(qrCode) && qrCode && (
              <div className="mt-3 flex justify-center">
                <img
                  src={qrCode}
                  alt="New Admin Authenticator QR code"
                  className="size-44 rounded-lg bg-white p-2"
                />
              </div>
            )}

            {secret && (
              <div className="mt-3 rounded-lg border border-border/70 bg-background p-2.5">
                <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
                  Manual setup key
                </p>
                <div className="mt-1 flex items-center justify-center gap-2">
                  <code className="select-all break-all font-mono text-xs text-foreground">
                    {secret}
                  </code>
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

          <form onSubmit={handleVerifyNewAuthenticator} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="new-auth-totp-code">6-digit code from new authenticator app</Label>
              <Input
                id="new-auth-totp-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="000000"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, ""))}
                className="h-11 bg-background text-center font-mono text-lg tracking-[0.35em]"
                autoFocus
              />
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="submit"
                variant="hero"
                className="flex-1"
                disabled={busy || !pendingFactorId}
              >
                {busy ? "Verifying…" : "Verify & Add App"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => void handleCancelEnrollment()}
              >
                Cancel
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
