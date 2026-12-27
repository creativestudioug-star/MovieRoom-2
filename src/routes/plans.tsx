import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Check, Ticket } from "lucide-react";
import { plansQuery } from "@/lib/catalog";
import { formatUGX } from "@/lib/format";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { PageHeader, Spinner } from "@/components/ms/PageHeader";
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
    <>
      <PageHeader title="Choose your plan" subtitle="Unlimited movies and series. Pay with MTN or Airtel Mobile Money. No hidden fees." />
      <div className="mx-auto max-w-6xl px-4 md:px-8">
        {isLoading ? (
          <Spinner />
        ) : activePlans.length === 0 ? (
          <div className="mx-auto max-w-lg rounded-2xl border border-border bg-surface p-8 text-center">
            <h2 className="text-3xl">Subscriptions not initialized yet</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              Subscriptions are loaded from the database. Apply the initial database migration in Supabase to load the UGX Weekly, Monthly, and Yearly subscriptions.
            </p>
          </div>
        ) : (
          <div className="grid gap-5 pt-2 sm:gap-6 md:grid-cols-3 md:items-center md:pt-0">
            {activePlans.map((p) => (
              <div
                key={p.id}
                className={cn(
                  "relative animate-fade-up rounded-2xl border bg-surface p-5 shadow-card transition-transform sm:p-6 md:p-8 sm:hover:-translate-y-1",
                  p.is_recommended ? "border-primary shadow-glow md:scale-105 md:py-12" : "border-border",
                )}
              >
                {p.is_recommended && (
                  <span className="absolute -top-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-gradient-primary px-4 py-1 text-xs font-bold uppercase tracking-widest text-primary-foreground">
                    Recommended
                  </span>
                )}
                <h2 className="text-2xl sm:text-3xl">{p.name} plan</h2>
                <p className="mt-3 font-display text-4xl leading-none sm:mt-4 sm:text-5xl md:text-6xl">{formatUGX(p.price_ugx)}</p>
                <p className="mt-1 text-sm text-muted-foreground">for {p.duration_days} days</p>
                {p.description && <p className="mt-3 text-sm text-muted-foreground">{p.description}</p>}
                <ul className="my-6 space-y-2.5 sm:my-8 sm:space-y-3">
                  {p.features.map((f) => (
                    <li key={f} className="flex gap-2 text-sm"><Check className="size-5 shrink-0 text-primary" /><span>{f}</span></li>
                  ))}
                </ul>
                <Button asChild variant={p.is_recommended ? "hero" : "secondary"} size="xl" className="w-full">
                  <Link to="/checkout/$plan" params={{ plan: p.code }}>Choose {p.name}</Link>
                </Button>
              </div>
            ))}
          </div>
        )}

        <div className="mx-auto mt-10 max-w-2xl rounded-2xl border border-border bg-surface p-5 sm:p-6">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Ticket className="size-4 text-primary" />
            <span>Have a promo code?</span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground sm:text-sm">
            Enter an eligible promotional code to unlock complimentary premium access or a subscription discount.
          </p>
          <div className="mt-4">
            {user ? (
              <PromoRedeemForm />
            ) : (
              <div className="flex flex-col items-start justify-between gap-3 rounded-xl border border-border bg-background/60 p-4 sm:flex-row sm:items-center">
                <p className="text-sm text-muted-foreground">
                  Sign in or create an account to redeem a promo code.
                </p>
                <Button asChild variant="secondary" size="sm">
                  <Link to="/auth" search={{ redirect: "/plans" }}>Sign in to redeem</Link>
                </Button>
              </div>
            )}
          </div>
        </div>

        <p className="mt-8 text-center text-xs text-muted-foreground">Your subscription is activated only after your mobile money payment is confirmed.</p>
      </div>
    </>
  );
}
