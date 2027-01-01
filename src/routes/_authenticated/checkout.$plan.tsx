import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { CheckCircle2, Loader2, Smartphone, Ticket, XCircle } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { plansQuery } from "@/lib/catalog";
import { formatDate, formatUGX } from "@/lib/format";
import { checkPayment, initiatePayment } from "@/lib/payments.functions";
import { getMyPromoStatusFn } from "@/lib/promo.functions";
import { computeDiscountedUgxPrice } from "@/lib/promo-rules";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ms/PageHeader";

export const Route = createFileRoute("/_authenticated/checkout/$plan")({
  head: () => ({ meta: [{ title: "Checkout — MovieStream" }, { name: "robots", content: "noindex" }] }),
  component: Checkout,
});

type Phase =
  | { kind: "form" }
  | { kind: "pending"; paymentId: string }
  | { kind: "timeout"; paymentId: string; reason: string }
  | { kind: "success" }
  | { kind: "failed"; reason?: string | null };

function Checkout() {
  const { plan: code } = Route.useParams();
  const { userId } = Route.useRouteContext();
  const qc = useQueryClient();
  const start = useServerFn(initiatePayment);
  const check = useServerFn(checkPayment);
  const fetchPromoStatus = useServerFn(getMyPromoStatusFn);
  const { data: plans = [], isLoading } = useQuery(plansQuery());
  const { data: promoStatus } = useQuery({
    queryKey: ["promo-status", userId],
    queryFn: () => fetchPromoStatus(),
  });
  const { data: profile } = useQuery({
    queryKey: ["profile", userId],
    queryFn: async () => (await supabase.from("profiles").select("*").eq("id", userId).maybeSingle()).data,
  });
  const [phone, setPhone] = useState("");
  const prefilledPhoneRef = useRef(false);
  const submitLockRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "form" });
  useEffect(() => {
    if (profile?.phone && !prefilledPhoneRef.current) {
      prefilledPhoneRef.current = true;
      setPhone((curr) => curr || profile.phone);
    }
  }, [profile]);

  // Poll the server (which re-verifies with MarzPay) while pending
  useEffect(() => {
    if (phase.kind !== "pending") return;
    let stop = false;
    let tries = 0;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (stop) return;
      tries++;
      try {
        const r = await check({ data: { paymentId: phase.paymentId } });
        if (stop) return;
        if (r.status === "successful") {
          setPhase({ kind: "success" });
          void qc.invalidateQueries({ queryKey: ["subscription"] });
          void qc.invalidateQueries({ queryKey: ["promo-status"] });
          void qc.invalidateQueries({ queryKey: ["stream"] });
          void qc.invalidateQueries({ queryKey: ["stream-ep"] });
          void qc.invalidateQueries({ queryKey: ["viewing-access"] });
          return;
        }
        if (r.status === "failed") {
          setPhase({ kind: "failed", reason: r.reason });
          return;
        }
      } catch {
        /* keep waiting */
      }
      if (stop) return;
      if (tries < 60) {
        timerId = setTimeout(tick, 5000);
      } else {
        setPhase({
          kind: "timeout",
          paymentId: phase.paymentId,
          reason:
            "We are still waiting for confirmation from your mobile money provider. If you approved the prompt on your phone, please check My Account → Payments before trying again.",
        });
      }
    };
    timerId = setTimeout(tick, 4000);
    return () => {
      stop = true;
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [phase, check, qc]);

  if (isLoading) return <Spinner />;
  const plan = plans.find((p) => p.code === code);
  if (!plan) return <div className="px-4 pt-32 text-center">Plan not found. <Link to="/plans" className="text-primary">See subscriptions</Link></div>;
  const activeDiscount = promoStatus?.activeDiscountPromo ?? null;
  const effectiveAmountUgx = activeDiscount
    ? computeDiscountedUgxPrice(plan.price_ugx, activeDiscount.discountPercentage)
    : plan.price_ugx;

  async function pay(e: FormEvent) {
    e.preventDefault();
    if (submitLockRef.current || busy) return;
    submitLockRef.current = true;
    setBusy(true);
    try {
      const r = await start({ data: { planCode: plan!.code, phone } });
      setPhase({ kind: "pending", paymentId: r.paymentId });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Payment could not be started");
    } finally {
      submitLockRef.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-md px-4 pb-10 pt-22 sm:pt-24 md:pt-28">
      <div className="min-w-0 rounded-2xl border border-border bg-surface p-5 shadow-card sm:p-6">
        {phase.kind === "form" && (
          <form onSubmit={pay} className="space-y-5">
            <div className="flex items-center gap-3">
              <Smartphone className="size-6 shrink-0 text-primary" />
              <h1 className="text-2xl sm:text-3xl">Mobile Money Checkout</h1>
            </div>
            <p className="text-sm text-muted-foreground">
              Enter your MTN or Airtel number to receive a payment prompt on your phone.
            </p>
            <div className="space-y-1.5">
              <Label htmlFor="phone">Mobile money number</Label>
              <Input
                id="phone"
                type="tel"
                required
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="0772 123456"
                className="h-12 bg-background text-base"
              />
            </div>
            <div className="rounded-lg bg-muted p-4 text-sm">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <span className="font-medium text-foreground">{plan.name}</span>
                  <span className="ml-1.5 text-xs text-muted-foreground">({plan.duration_days} days)</span>
                </div>
                <div className="flex items-baseline gap-2 shrink-0">
                  {activeDiscount && (
                    <span className="text-xs text-muted-foreground line-through">{formatUGX(plan.price_ugx)}</span>
                  )}
                  <span className="font-bold text-foreground">{formatUGX(effectiveAmountUgx)}</span>
                </div>
              </div>
              {activeDiscount && (
                <p className="mt-2 inline-flex items-center gap-1.5 rounded bg-primary/15 px-2 py-0.5 text-xs font-semibold text-primary">
                  <Ticket className="size-3" />
                  {activeDiscount.promoCode} · {activeDiscount.discountPercentage}% off
                </p>
              )}
            </div>
            <Button type="submit" variant="hero" size="xl" className="w-full" disabled={busy}>
              {busy ? <><Loader2 className="animate-spin" /> Starting…</> : `Pay ${formatUGX(effectiveAmountUgx)}`}
            </Button>
          </form>
        )}
        {phase.kind === "pending" && (
          <div className="space-y-4 py-6 text-center">
            <Loader2 className="mx-auto size-14 animate-spin text-primary" />
            <h2 className="text-3xl">Payment pending</h2>
            <p className="text-sm text-muted-foreground">Check your phone and enter your mobile money PIN to approve {formatUGX(effectiveAmountUgx)}. This page updates automatically.</p>
            <Button type="button" variant="ghost" size="sm" onClick={() => setPhase({ kind: "form" })}>
              Use a different number
            </Button>
          </div>
        )}
        {phase.kind === "success" && (
          <div className="space-y-4 py-6 text-center">
            <CheckCircle2 className="mx-auto size-14 text-success" />
            <h2 className="text-3xl">Payment successful</h2>
            <p className="text-sm text-muted-foreground">Your {plan.name} plan is active. Access until {formatDate(new Date(Date.now() + plan.duration_days * 864e5))} or later if you renewed early.</p>
            <Button asChild variant="hero" size="xl"><Link to="/">Start watching</Link></Button>
          </div>
        )}
        {phase.kind === "timeout" && (
          <div className="space-y-4 py-6 text-center">
            <Loader2 className="mx-auto size-14 text-primary" />
            <h2 className="text-3xl">Still waiting for confirmation</h2>
            <p className="text-sm text-muted-foreground">{phase.reason}</p>
            <div className="flex flex-col gap-2">
              <Button variant="hero" size="xl" onClick={() => setPhase({ kind: "pending", paymentId: phase.paymentId })}>
                Check status again
              </Button>
              <Button asChild variant="outline" size="lg">
                <Link to="/account">View my payments</Link>
              </Button>
            </div>
          </div>
        )}
        {phase.kind === "failed" && (
          <div className="space-y-4 py-6 text-center">
            <XCircle className="mx-auto size-14 text-destructive" />
            <h2 className="text-3xl">Payment failed</h2>
            <p className="text-sm text-muted-foreground">
              {phase.reason || "The payment was declined or cancelled."}{" "}
              {/mismatch/i.test(phase.reason ?? "")
                ? "If mobile money was deducted, please refresh your account or contact support."
                : "If you saw a deduction on your phone, check My Account → Payments or contact support."}
            </p>
            <Button variant="hero" size="xl" onClick={() => setPhase({ kind: "form" })}>Try again</Button>
          </div>
        )}
      </div>
    </div>
  );
}
