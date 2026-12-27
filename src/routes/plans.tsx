import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Check, Ticket } from "lucide-react";
import { plansQuery } from "@/lib/catalog";
import { formatUGX } from "@/lib/format";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { PageBackButton, Spinner } from "@/components/ms/PageHeader";
import { PromoRedeemForm } from "@/components/ms/PromoRedeemForm";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/plans")({
  loader: async ({ context }) => {
    if (typeof window !== "undefined") {
      void context.queryClient.prefetchQuery(plansQuery());
      return;
    }
    await context.queryClient.ensureQueryData(plansQuery()).catch(() => null);
  },
  head: () => ({
    meta: [
      { title: "Subscriptions in UGX — MovieStream" },
      { name: "description", content: "Pick a MovieStream plan and pay in UGX with MTN or Airtel mobile money." },
      { property: "og:title", content: "Subscriptions — MovieStream" },
      { property: "og:description", content: "Unlimited movies and series. Pay with mobile money." },
    ],
  }),
  component: Plans,
});

function Plans() {
  const { user } = useAuth();
  const { data: plans = [], isLoading } = useQuery(plansQuery());
  const activePlans = plans.filter((p) => p.active);
  return (
    <div className="mx-auto max-w-4xl px-4 pb-6 pt-20 sm:pt-24 md:px-6">
      <div className="mb-4 sm:mb-5">
        <div className="flex items-center gap-2.5 sm:gap-3">
          <PageBackButton fallbackTo="/" />
          <h1 className="min-w-0 break-words text-3xl leading-none sm:text-4xl md:text-5xl">Choose your plan</h1>
        </div>
        <p className="mt-1.5 text-xs text-muted-foreground sm:text-sm">
          Unlimited movies and series. Pay with MTN or Airtel Mobile Money.
        </p>
      </div>

      {isLoading ? (
        <Spinner />
      ) : activePlans.length === 0 ? (
        <div className="mx-auto max-w-lg rounded-2xl border border-border bg-surface p-6 text-center">
          <h2 className="text-2xl sm:text-3xl">Subscriptions not initialized yet</h2>
          <p className="mt-2 text-xs text-muted-foreground sm:text-sm">
            Subscriptions are loaded from the database. Apply the initial database migration in Supabase to load the UGX Weekly, Monthly, and Yearly subscriptions.
          </p>
        </div>
      ) : (
        <div className="grid gap-2.5 sm:grid-cols-3 sm:items-stretch sm:gap-3.5">
          {activePlans.map((p) => (
            <div
              key={p.id}
              className={cn(
                "relative flex items-center justify-between gap-3 animate-fade-up rounded-xl border bg-surface px-3.5 py-3 shadow-card transition-transform sm:flex-col sm:items-stretch sm:justify-start sm:gap-0 sm:p-4 sm:hover:-translate-y-0.5",
                p.is_recommended ? "border-primary shadow-glow" : "border-border",
              )}
            >
              {p.is_recommended && (
                <span className="hidden sm:inline-block absolute -top-2.5 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-gradient-primary px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-widest text-primary-foreground">
                  Popular
                </span>
              )}

              <div className="min-w-0 flex-1 sm:flex sm:flex-col">
                <div className="flex items-center gap-2">
                  <h2 className="truncate text-lg leading-tight sm:text-xl">{p.name}</h2>
                  {p.is_recommended && (
                    <span className="shrink-0 rounded-full bg-gradient-primary px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-primary-foreground sm:hidden">
                      Popular
                    </span>
                  )}
                </div>
                <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 sm:mt-1.5 sm:flex-col sm:gap-0">
                  <p className="font-display text-2xl leading-none sm:text-3xl">{formatUGX(p.price_ugx)}</p>
                  <p className="text-[11px] text-muted-foreground sm:mt-0.5">for {p.duration_days} days</p>
                </div>
                {p.description && (
                  <p className="mt-1 line-clamp-1 text-[11px] text-muted-foreground sm:line-clamp-2 sm:mt-1.5">
                    {p.description}
                  </p>
                )}
                {p.features.length > 0 && (
                  <ul className="my-3 hidden flex-1 space-y-1 sm:block">
                    {p.features.slice(0, 4).map((f) => (
                      <li key={f} className="flex gap-1.5 text-[11px] leading-snug">
                        <Check className="mt-0.5 size-3.5 shrink-0 text-primary" />
                        <span>{f}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <Button asChild variant="hero" size="sm" className="h-9 shrink-0 px-4 text-xs font-semibold sm:mt-auto sm:h-9 sm:w-full">
                <Link to="/checkout/$plan" params={{ plan: p.code }}>
                  <span className="sm:hidden">Choose</span>
                  <span className="hidden sm:inline">Choose {p.name}</span>
                </Link>
              </Button>
            </div>
          ))}
        </div>
      )}

      <div className="mx-auto mt-5 max-w-2xl rounded-xl border border-border bg-surface p-3.5 sm:mt-6 sm:p-4">
        <div className="flex items-center gap-2 text-xs font-semibold text-foreground sm:text-sm">
          <Ticket className="size-3.5 text-primary sm:size-4" />
          <span>Have a promo code?</span>
        </div>
        <div className="mt-2.5">
          {user ? (
            <PromoRedeemForm />
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2.5">
              <p className="text-xs text-muted-foreground">
                Sign in to redeem a promo code.
              </p>
              <Button asChild variant="secondary" size="sm" className="h-8 text-xs">
                <Link to="/auth" search={{ redirect: "/plans" }}>Sign in</Link>
              </Button>
            </div>
          )}
        </div>
      </div>

      <p className="mt-4 text-center text-[11px] text-muted-foreground">
        Your subscription is activated only after your mobile money payment is confirmed.
      </p>
    </div>
  );
}
