import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { normaliseUgPhone } from "./subscription-rules";

export const initiatePayment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z
      .object({ planCode: z.string().trim().min(1).max(40), phone: z.string().trim().min(9).max(25) })
      .strict()
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { assertServerFnRateLimit, getClientIpAddress } = await import("./rate-limit.server");
    const ip = getClientIpAddress(getRequest());
    await assertServerFnRateLimit(
      "payment_initiate_ip",
      ip,
      "Too many payment attempts from this network. Please try again in a few minutes.",
    );
    await assertServerFnRateLimit(
      "payment_initiate_user",
      context.userId,
      "Too many payment attempts. Please wait a few minutes before retrying.",
    );

    const phone = normaliseUgPhone(data.phone);
    if (!phone) throw new Error("Enter a valid MTN or Airtel Uganda number, e.g. 0772 123456");
    const { MarzPayError, isDefinitiveMarzPayRejection, marzCollect, marzpayConfigured } =
      await import("./marzpay.server");
    if (!marzpayConfigured()) throw new Error("Payments are not configured yet. Please contact support.");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: plan } = await supabaseAdmin.from("subscription_plans").select("*").eq("code", data.planCode).eq("active", true).maybeSingle();
    if (!plan) throw new Error("Plan not found");

    // Reuse an existing recent pending payment for the same plan to prevent accidental double charges
    const pendingCutoffIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const { data: existingPending } = await supabaseAdmin
      .from("payments")
      .select("id, amount_ugx")
      .eq("user_id", context.userId)
      .eq("plan_id", plan.id)
      .eq("status", "pending")
      .gte("created_at", pendingCutoffIso)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existingPending) {
      return {
        paymentId: existingPending.id,
        chargedAmountUgx: existingPending.amount_ugx,
        reused: true,
      };
    }

    // Apply any active server-verified subscription_discount promo code (never trusting client price)
    const {
      getActiveUserDiscountPromoServer,
      releaseReservedDiscountPromoServer,
      reserveDiscountPromoForPaymentServer,
    } = await import("./promo.server");
    const { computeDiscountedUgxPrice } = await import("./promo-rules");
    const candidatePromo = await getActiveUserDiscountPromoServer(context.userId).catch(() => null);

    const reference = crypto.randomUUID();
    const { data: payment, error } = await supabaseAdmin
      .from("payments")
      .insert({
        user_id: context.userId,
        plan_id: plan.id,
        amount_ugx: plan.price_ugx,
        phone,
        reference,
        status: "pending",
      })
      .select("*")
      .single();
    if (error || !payment) throw new Error("Could not start payment");

    // Atomically reserve the single-use discount code for THIS payment so concurrent checkouts cannot reuse it
    let discountPromo: typeof candidatePromo = null;
    if (candidatePromo) {
      const reserved = await reserveDiscountPromoForPaymentServer(candidatePromo.redemptionId, payment.id);
      if (reserved) {
        discountPromo = candidatePromo;
      }
    }

    const chargeAmountUgx = discountPromo
      ? computeDiscountedUgxPrice(plan.price_ugx, discountPromo.discountPercentage)
      : plan.price_ugx;

    const promoMeta = discountPromo
      ? {
          appliedPromoRedemptionId: discountPromo.redemptionId,
          appliedPromoCode: discountPromo.promoCode,
          discountPercentage: discountPromo.discountPercentage,
          originalAmountUgx: plan.price_ugx,
        }
      : null;

    if (discountPromo) {
      await supabaseAdmin
        .from("payments")
        .update({ amount_ugx: chargeAmountUgx, raw: promoMeta })
        .eq("id", payment.id);
    }

    const { getPublicSiteOrigin } = await import("./env.server");
    const origin = getPublicSiteOrigin(getRequest());
    let res: Awaited<ReturnType<typeof marzCollect>>;
    try {
      res = await marzCollect({
        amount: chargeAmountUgx,
        phone,
        reference: payment.reference || reference,
        description: discountPromo
          ? `MovieStream ${plan.name} plan (${discountPromo.discountPercentage}% off - ${discountPromo.promoCode})`
          : `MovieStream ${plan.name} plan`,
        callbackUrl: `${origin}/api/public/marzpay/webhook`,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Payment request failed";
      const raw = e instanceof MarzPayError ? e.raw : null;
      if (isDefinitiveMarzPayRejection(e)) {
        await supabaseAdmin
          .from("payments")
          .update({ status: "failed", failure_reason: msg, raw })
          .eq("id", payment.id);
        if (discountPromo) {
          await releaseReservedDiscountPromoServer(discountPromo.redemptionId, payment.id).catch(() => {});
        }
        throw new Error(msg);
      }
      await supabaseAdmin
        .from("payments")
        .update({
          status: "pending",
          failure_reason: `Pending provider verification: ${msg}`.slice(0, 500),
          ...(raw
            ? {
                raw: promoMeta
                  ? { ...(typeof raw === "object" ? (raw as Record<string, unknown>) : {}), ...promoMeta }
                  : raw,
              }
            : {}),
        })
        .eq("id", payment.id);
      return {
        paymentId: payment.id,
        chargedAmountUgx: chargeAmountUgx,
        pendingVerification: true,
      };
    }

    const mergedRaw = promoMeta
      ? { ...(typeof res.raw === "object" && res.raw ? (res.raw as Record<string, unknown>) : {}), ...promoMeta }
      : res.raw;
    await supabaseAdmin
      .from("payments")
      .update({
        provider_uuid: res.uuid ?? null,
        provider_reference: res.providerReference ?? null,
        raw: mergedRaw,
      })
      .eq("id", payment.id);
    return { paymentId: payment.id, chargedAmountUgx: chargeAmountUgx };
  });

export const checkPayment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => z.object({ paymentId: z.string().uuid() }).strict().parse(d))
  .handler(async ({ data, context }) => {
    const { assertServerFnRateLimit } = await import("./rate-limit.server");
    await assertServerFnRateLimit(
      "payment_status",
      context.userId,
      "Too many payment status checks. Please wait a moment.",
    );
    // RLS + explicit user_id ownership check: user can only see their own payment
    const { data: p } = await context.supabase
      .from("payments")
      .select("id,status,failure_reason")
      .eq("id", data.paymentId)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (!p) throw new Error("Payment not found");
    if (p.status === "failed") return { status: p.status, reason: p.failure_reason, subscriptionActivated: false };
    const { settlePaymentDetailed } = await import("./payment-settle.server");
    try {
      const result = await settlePaymentDetailed(p.id);
      return {
        status: result.status,
        reason: result.failureReason,
        subscriptionActivated: result.subscriptionActivated,
      };
    } catch {
      return {
        status: p.status,
        reason: p.failure_reason,
        subscriptionActivated: false,
      };
    }
  });

export const reconcileMyPendingPayments = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { assertServerFnRateLimit } = await import("./rate-limit.server");
    await assertServerFnRateLimit(
      "payment_status",
      context.userId,
      "Too many payment sync checks. Please wait a moment.",
    );
    const { reconcilePayments } = await import("./payment-settle.server");
    return reconcilePayments({
      userId: context.userId,
      limit: 15,
      lookbackDays: 30,
    });
  });
