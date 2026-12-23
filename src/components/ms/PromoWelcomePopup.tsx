import { useEffect, useState, type FormEvent } from "react";
import { useLocation } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { CheckCircle2, Loader2, Sparkles, Ticket, X } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import {
  dismissPromoPopupFn,
  getMyPromoStatusFn,
  redeemPromoCodeFn,
} from "@/lib/promo.functions";
import { normalizePromoCode } from "@/lib/promo-rules";
import { formatDateTime } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  isWhatsAppModalOpen,
  subscribeWhatsAppModalVisibility,
} from "@/lib/whatsapp-community";
import { LogoMark } from "./Logo";

const LOCAL_DISMISS_PREFIX = "ms:promo-popup-dismissed:";

function wasLocallyDismissed(userId: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(`${LOCAL_DISMISS_PREFIX}${userId}`) === "1";
  } catch {
    return false;
  }
}

function markLocallyDismissed(userId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(`${LOCAL_DISMISS_PREFIX}${userId}`, "1");
  } catch {
    // ignore
  }
}

/**
 * Optional post-registration promotional code popup.
 *
 * Rules enforced:
 * - Appears ONLY after registration & login, never before registration.
 * - Never pre-fills or auto-applies any promo code (e.g., WIRELESS must be entered manually).
 * - Closing or clicking Skip records dismissal server-side so it never reappears repeatedly.
 */
export function PromoWelcomePopup() {
  const { user, loading } = useAuth();
  const { pathname } = useLocation();
  const qc = useQueryClient();

  const fetchStatus = useServerFn(getMyPromoStatusFn);
  const dismissFn = useServerFn(dismissPromoPopupFn);
  const redeemFn = useServerFn(redeemPromoCodeFn);

  const [codeInput, setCodeInput] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [closedLocally, setClosedLocally] = useState(false);
  const [whatsappOpen, setWhatsappOpen] = useState(false);
  const [successData, setSuccessData] = useState<{
    message: string;
    promoCode: string;
    accessExpiresAt: string;
  } | null>(null);

  useEffect(() => {
    setWhatsappOpen(isWhatsAppModalOpen());
    return subscribeWhatsAppModalVisibility(setWhatsappOpen);
  }, []);

  const hiddenRoute =
    pathname.startsWith("/auth") ||
    pathname.startsWith("/register") ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/watch");

  const statusQuery = useQuery({
    queryKey: ["promo-status", user?.id],
    enabled: Boolean(!loading && user?.id && !hiddenRoute),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    queryFn: () => fetchStatus(),
  });

  useEffect(() => {
    setClosedLocally(false);
    setSuccessData(null);
    setErrorMsg(null);
    setCodeInput("");
  }, [user?.id]);

  const dismissMutation = useMutation({
    mutationFn: () => dismissFn(),
    onSettled: () => {
      if (user?.id) markLocallyDismissed(user.id);
      setClosedLocally(true);
      void qc.invalidateQueries({ queryKey: ["promo-status"] });
    },
  });

  const redeemMutation = useMutation({
    mutationFn: (rawCode: string) => redeemFn({ data: { code: rawCode } }),
    onSuccess: (res) => {
      if (!res.ok) {
        setErrorMsg(res.message);
        return;
      }
      setErrorMsg(null);
      if (user?.id) markLocallyDismissed(user.id);
      setSuccessData({
        message: res.message,
        promoCode: res.redemption?.promoCode ?? normalizePromoCode(codeInput),
        accessExpiresAt: res.redemption?.accessExpiresAt ?? "",
      });
      toast.success(res.message);
      void qc.invalidateQueries({ queryKey: ["promo-status"] });
      void qc.invalidateQueries({ queryKey: ["subscription"] });
      void qc.invalidateQueries({ queryKey: ["viewing-access"] });
      void qc.invalidateQueries({ queryKey: ["stream"] });
      void qc.invalidateQueries({ queryKey: ["stream-ep"] });
    },
    onError: (err) => {
      setErrorMsg(err instanceof Error ? err.message : "Could not redeem promo code. Please try again.");
    },
  });

  const shouldRender = Boolean(
    user?.id &&
      !hiddenRoute &&
      !closedLocally &&
      !whatsappOpen &&
      (successData !== null ||
        (statusQuery.data?.shouldShowWelcomePopup && !wasLocallyDismissed(user.id))),
  );

  useEffect(() => {
    if (!shouldRender) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (successData) {
          setClosedLocally(true);
          setSuccessData(null);
        } else if (!dismissMutation.isPending) {
          dismissMutation.mutate();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shouldRender, successData, dismissMutation]);

  if (!shouldRender) return null;

  function handleSkipOrClose() {
    if (successData) {
      setClosedLocally(true);
      setSuccessData(null);
      return;
    }
    if (dismissMutation.isPending) return;
    dismissMutation.mutate();
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setErrorMsg(null);
    const clean = normalizePromoCode(codeInput);
    if (!clean) {
      setErrorMsg("Invalid promo code. Please check the code and try again.");
      return;
    }
    redeemMutation.mutate(clean);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="promo-welcome-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleSkipOrClose();
      }}
    >
      <div className="relative w-full max-w-md animate-fade-up overflow-hidden rounded-2xl border border-primary/30 bg-surface p-5 shadow-card sm:p-7">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 left-1/2 h-44 w-72 -translate-x-1/2 rounded-full bg-primary/20 blur-3xl"
        />

        <button
          type="button"
          onClick={handleSkipOrClose}
          aria-label="Close popup"
          className="absolute right-3 top-3 inline-flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="size-4" />
        </button>

        <div className="relative">
          <div className="mb-4 flex items-center gap-3">
            <LogoMark className="size-10 shrink-0" />
            <div className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background/70 px-2.5 py-1 text-xs font-medium text-muted-foreground">
              <Sparkles className="size-3.5 text-primary" />
              <span>Optional Promotional Access</span>
            </div>
          </div>

          {successData ? (
            <div className="space-y-4">
              <div className="flex items-start gap-3 rounded-xl border border-success/30 bg-success/10 p-4">
                <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success" />
                <div className="min-w-0 space-y-1">
                  <p className="text-sm font-semibold text-foreground">{successData.message}</p>
                  {successData.accessExpiresAt && (
                    <p className="text-xs text-muted-foreground">
                      Active until {formatDateTime(successData.accessExpiresAt)}
                    </p>
                  )}
                </div>
              </div>
              <Button
                type="button"
                variant="hero"
                size="xl"
                className="w-full"
                onClick={handleSkipOrClose}
              >
                Start Watching
              </Button>
            </div>
          ) : (
            <>
              <h2
                id="promo-welcome-title"
                className="font-display text-3xl leading-tight tracking-wide text-foreground sm:text-4xl"
              >
                Welcome to MovieStream!
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                Have a promo code? Enter it below to unlock premium access for a limited time.
              </p>

              <form onSubmit={handleSubmit} className="mt-5 space-y-4" suppressHydrationWarning>
                <div className="space-y-1.5">
                  <label htmlFor="welcome-promo-code" className="sr-only">
                    Enter promo code
                  </label>
                  <div className="relative">
                    <Ticket className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      id="welcome-promo-code"
                      value={codeInput}
                      onChange={(e) => {
                        setErrorMsg(null);
                        setCodeInput(normalizePromoCode(e.target.value));
                      }}
                      placeholder="Enter promo code"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={32}
                      disabled={redeemMutation.isPending || dismissMutation.isPending}
                      className="h-12 bg-background pl-10 font-mono text-base uppercase tracking-wider sm:text-sm"
                    />
                  </div>
                </div>

                {errorMsg && (
                  <div
                    role="alert"
                    className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
                  >
                    {errorMsg}
                  </div>
                )}

                <div className="flex flex-col gap-2.5 sm:flex-row">
                  <Button
                    type="submit"
                    variant="hero"
                    size="xl"
                    disabled={redeemMutation.isPending || dismissMutation.isPending}
                    className="w-full sm:flex-1"
                  >
                    {redeemMutation.isPending ? (
                      <>
                        <Loader2 className="size-4 animate-spin" /> Redeeming…
                      </>
                    ) : (
                      "Redeem Code"
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xl"
                    disabled={redeemMutation.isPending || dismissMutation.isPending}
                    onClick={handleSkipOrClose}
                    className="w-full sm:w-28"
                  >
                    Skip
                  </Button>
                </div>

                <p className="text-center text-xs text-muted-foreground">
                  No code? Click Skip — you can always redeem a promo code later in My Account.
                </p>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
