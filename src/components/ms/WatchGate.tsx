import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, Crown, Smartphone, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { applyCdnImageFallback, toCdnAssetUrl } from "@/lib/cdn";
import { plansQuery } from "@/lib/catalog";
import { formatUGX } from "@/lib/format";
import { cn } from "@/lib/utils";
import { LogoMark } from "./Logo";

export type PaywallVariant = "preview-ended" | "promo-expired";

export function SubscriptionRequiredModal({
  title,
  backTo = "/",
  variant = "preview-ended",
  onMaybeLater,
}: {
  title?: string;
  backTo?: string;
  variant?: PaywallVariant;
  onMaybeLater?: () => void;
}) {
  const isPromoExpired = variant === "promo-expired";
  const { data: plans = [] } = useQuery({
    ...plansQuery(),
    enabled: isPromoExpired,
  });
  const activePlans = plans.filter((p) => p.active);
  const recommendedPlan = activePlans.find((p) => p.is_recommended) ?? activePlans[0] ?? null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="subscription-modal-title"
      className={cn(
        "relative w-full animate-fade-up overflow-hidden rounded-2xl border border-primary/30 bg-surface/95 p-5 text-center shadow-card backdrop-blur-md sm:p-8",
        isPromoExpired ? "max-w-3xl" : "max-w-md",
      )}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-24 left-1/2 h-48 w-72 -translate-x-1/2 rounded-full bg-primary/20 blur-3xl"
      />
      <div className="relative">
        <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-2xl border border-primary/30 bg-primary/15 text-primary shadow-sm sm:mb-4 sm:size-14">
          <Crown className="size-6 sm:size-7" />
        </div>
        <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-border bg-background/60 px-3 py-1 text-xs font-medium text-muted-foreground">
          <Sparkles className="size-3.5 text-primary" />
          <span>MovieStream Premium</span>
        </div>
        <h2
          id="subscription-modal-title"
          className="mt-2 font-display text-2xl leading-tight tracking-wide text-foreground sm:text-4xl"
        >
          {isPromoExpired
            ? "Your promotional access has expired."
            : "Your Movie Experience Deserves More!"}
        </h2>
        <p className="mx-auto mt-2.5 max-w-xl text-sm leading-relaxed text-muted-foreground sm:mt-3 sm:text-base">
          {isPromoExpired
            ? "Subscribe to continue enjoying premium movies and exclusive content on MovieStream."
            : "Your free viewing time has ended. Subscribe now to enjoy unlimited movies and series."}
        </p>
        {title && (
          <p className="mt-2 truncate text-xs text-muted-foreground/80">
            Continue watching <span className="font-medium text-foreground">{title}</span> without limits
          </p>
        )}

        {isPromoExpired && activePlans.length > 0 && (
          <div className="mt-6 text-left">
            <div className="grid gap-3 sm:grid-cols-3">
              {activePlans.map((p) => (
                <Link
                  key={p.id}
                  to="/checkout/$plan"
                  params={{ plan: p.code }}
                  className={cn(
                    "group flex flex-col justify-between rounded-xl border bg-background/70 p-4 transition-colors hover:border-primary/70",
                    p.is_recommended ? "border-primary/60 shadow-glow" : "border-border",
                  )}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-display text-xl tracking-wide text-foreground">
                        {p.name}
                      </span>
                      {p.is_recommended && (
                        <span className="rounded bg-primary/20 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-primary">
                          Best Value
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 font-display text-3xl leading-none text-foreground">
                      {formatUGX(p.price_ugx)}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {p.duration_days} {p.duration_days === 1 ? "day" : "days"} of unlimited access
                    </p>
                    {p.features.length > 0 && (
                      <ul className="mt-3 space-y-1 text-xs text-muted-foreground">
                        {p.features.slice(0, 3).map((f) => (
                          <li key={f} className="flex items-start gap-1.5">
                            <Check className="mt-0.5 size-3.5 shrink-0 text-primary" />
                            <span>{f}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <span className="mt-3 inline-flex items-center justify-center rounded-lg bg-primary/15 px-3 py-1.5 text-xs font-semibold text-primary transition-colors group-hover:bg-primary group-hover:text-primary-foreground">
                    Select {p.name}
                  </span>
                </Link>
              ))}
            </div>
            <p className="mt-3 flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
              <Smartphone className="size-3.5 text-primary" />
              <span>Pay instantly with MTN Mobile Money or Airtel Money (UGX)</span>
            </p>
          </div>
        )}

        <div className={cn("mt-6 flex flex-col gap-2.5", isPromoExpired && "sm:flex-row sm:justify-center")}>
          {isPromoExpired ? (
            <>
              <Button asChild variant="hero" size="xl" className="w-full sm:flex-1">
                {recommendedPlan ? (
                  <Link to="/checkout/$plan" params={{ plan: recommendedPlan.code }}>
                    Subscribe Now
                  </Link>
                ) : (
                  <Link to="/plans">Subscribe Now</Link>
                )}
              </Button>
              <Button asChild variant="secondary" size="xl" className="w-full sm:flex-1">
                <Link to="/plans">View Subscriptions</Link>
              </Button>
            </>
          ) : (
            <Button asChild variant="hero" size="xl" className="w-full">
              <Link to="/plans">View Subscriptions</Link>
            </Button>
          )}
        </div>

        <div className="mt-2.5">
          {onMaybeLater ? (
            <Button
              type="button"
              variant="ghost"
              size="lg"
              onClick={onMaybeLater}
              className="w-full text-muted-foreground hover:text-foreground"
            >
              Maybe Later
            </Button>
          ) : (
            <Button
              asChild
              variant="ghost"
              size="lg"
              className="w-full text-muted-foreground hover:text-foreground"
            >
              <Link to={backTo} replace>Maybe Later</Link>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export function Paywall({
  backdrop,
  title,
  backTo = "/",
  variant = "preview-ended",
  onMaybeLater,
}: {
  backdrop?: string;
  title: string;
  backTo?: string;
  variant?: PaywallVariant;
  onMaybeLater?: () => void;
}) {
  return (
    <div className="fixed inset-0 z-[60] flex min-h-[100dvh] flex-col items-center justify-center overflow-y-auto bg-background p-4 sm:p-6">
      {backdrop && (
        <img
          src={toCdnAssetUrl(backdrop)}
          alt=""
          referrerPolicy="no-referrer"
          onError={(e) => {
            if (!applyCdnImageFallback(e.currentTarget)) {
              e.currentTarget.style.display = "none";
            }
          }}
          className="absolute inset-0 size-full object-cover opacity-25 blur-sm"
        />
      )}
      <div className="absolute inset-0 bg-gradient-to-t from-background via-background/70 to-background/60" />
      <div
        className={cn(
          "relative z-10 flex w-full flex-col items-center",
          variant === "promo-expired" ? "max-w-3xl" : "max-w-md",
        )}
      >
        <LogoMark className="mb-5 size-11" />
        <SubscriptionRequiredModal
          title={title}
          backTo={backTo}
          variant={variant}
          onMaybeLater={onMaybeLater}
        />
      </div>
    </div>
  );
}

export function PlayerLoading({
  backdrop,
  title,
  subtitle,
  backTo,
  onCancel,
}: {
  backdrop?: string | undefined;
  title?: string | undefined;
  subtitle?: string | undefined;
  stage?: string | undefined;
  backTo?: string | undefined;
  onCancel?: (() => void) | undefined;
} = {}) {
  return (
    <div className="fixed inset-0 z-[60] flex h-[100dvh] w-full flex-col justify-between overflow-hidden bg-black text-white select-none">
      {backdrop ? (
        <img
          src={toCdnAssetUrl(backdrop)}
          alt=""
          referrerPolicy="no-referrer"
          onError={(e) => {
            if (!applyCdnImageFallback(e.currentTarget)) {
              e.currentTarget.style.display = "none";
            }
          }}
          className="pointer-events-none absolute inset-0 size-full object-cover opacity-20"
        />
      ) : null}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/80 via-black/40 to-black/90"
      />

      {/* Top player bar */}
      <div className="ms-player-safe-top relative z-10 flex items-center gap-3 pb-6 sm:gap-4">
        {onCancel ? (
          <button
            type="button"
            onClick={onCancel}
            aria-label="Back"
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 active:scale-95"
          >
            <ArrowLeft className="size-5 sm:size-6" />
          </button>
        ) : backTo ? (
          <Link
            to={backTo}
            replace
            aria-label="Back"
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 active:scale-95"
          >
            <ArrowLeft className="size-5 sm:size-6" />
          </Link>
        ) : null}
        <div className="min-w-0 flex-1 space-y-1">
          {title ? (
            <p className="truncate font-display text-xl leading-none tracking-wide text-white sm:text-2xl md:text-3xl">
              {title}
            </p>
          ) : null}
          {subtitle ? (
            <p className="truncate text-xs text-white/70 sm:text-sm">{subtitle}</p>
          ) : null}
        </div>
      </div>

      {/* Simple centered loader while stream is not ready */}
      <div
        role="status"
        aria-label="Loading playback"
        data-testid="player-loader"
        className="pointer-events-none absolute inset-0 flex items-center justify-center"
      >
        <span className="size-11 animate-spin rounded-full border-[3px] border-white/20 border-t-primary" />
      </div>
    </div>
  );
}
