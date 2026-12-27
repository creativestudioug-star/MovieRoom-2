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

type Phase = { kind: "form" } | { kind: "pending"; paymentId: string } | { kind: "success" } | { kind: "failed"; reason?: string | null };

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
          kind: "failed",
          reason:
            "Payment confirmation timed out. If you approved the prompt on your phone, check My Account → Payments before retrying.",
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
    <div className="mx-auto grid max-w-4xl gap-5 px-4 pb-10 pt-22 sm:gap-6 sm:pt-24 md:grid-cols-[1fr_1.2fr] md:pt-28">
      <div className="min-w-0 rounded-2xl border border-border bg-surface p-5 sm:p-6">
        <p className="text-xs uppercase tracking-widest text-muted-foreground">Your plan</p>
        <h1 className="mt-2 text-3xl sm:text-4xl">{plan.name} plan</h1>
        <div className="mt-3 flex flex-wrap items-baseline gap-2.5 sm:mt-4">
          <p className="font-display text-4xl sm:text-5xl">{formatUGX(effectiveAmountUgx)}</p>
          {activeDiscount && (
            <span className="text-sm text-muted-foreground line-through">{formatUGX(plan.price_ugx)}</span>
          )}
        </div>
        {activeDiscount && (
          <p className="mt-1.5 inline-flex items-center gap-1.5 rounded-md bg-primary/15 px-2.5 py-1 text-xs font-semibold text-primary">
            <Ticket className="size-3.5" />
            {activeDiscount.promoCode} · {activeDiscount.discountPercentage}% discount applied
          </p>
        )}
        <p className="mt-1 text-sm text-muted-foreground">{plan.duration_days} days of access</p>
        <ul className="mt-5 space-y-2 text-sm text-muted-foreground sm:mt-6">{plan.features.map((f) => <li key={f}>• {f}</li>)}</ul>
        <Link to="/plans" className="mt-5 inline-block text-sm text-primary hover:underline sm:mt-6">Change plan</Link>
      </div>

      <div className="min-w-0 rounded-2xl border border-border bg-surface p-5 sm:p-6">
        {phase.kind === "form" && (
          <form onSubmit={pay} className="space-y-5">
            <div className="flex items-center gap-3"><Smartphone className="size-6 shrink-0 text-primary" /><h2 className="text-2xl sm:text-3xl">Pay with Mobile Money</h2></div>
            <p className="text-sm text-muted-foreground">MTN and Airtel Uganda supported. You'll get a prompt on your phone to approve the payment.</p>
            <div className="space-y-1.5">
              <Label htmlFor="phone">Mobile money number</Label>
              <Input id="phone" type="tel" required value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="0772 123456" className="h-11 bg-background text-base sm:text-sm" />
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg bg-muted p-4 text-sm"><span>Total</span><span className="font-bold">{formatUGX(effectiveAmountUgx)}</span></div>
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
        {phase.kind === "failed" && (
          <div className="space-y-4 py-6 text-center">
            <XCircle className="mx-auto size-14 text-destructive" />
            <h2 className="text-3xl">Payment failed</h2>
            <p className="text-sm text-muted-foreground">
              {phase.reason || "The payment was declined or cancelled."}{" "}
              {/mismatch/i.test(phase.reason ?? "")
                ? "If mobile money was deducted, please refresh your account or contact support."
                : "You have not been charged."}
            </p>
            <Button variant="hero" size="xl" onClick={() => setPhase({ kind: "form" })}>Try again</Button>
          </div>
        )}
      </div>
    </div>
  );
}
