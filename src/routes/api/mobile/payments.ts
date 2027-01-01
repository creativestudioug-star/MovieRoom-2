import { createFileRoute } from "@tanstack/react-router";
import { getPublicSiteOrigin, sanitizeServerError } from "@/lib/env.server";
import { buildStrictCorsHeaders } from "@/lib/http-security.server";
import {
  buildRateLimitedResponse,
  checkRateLimit,
  getClientIpAddress,
} from "@/lib/rate-limit.server";
import { normaliseUgPhone } from "@/lib/subscription-rules";
import { MobilePaymentsBodySchema, parseStrictJsonBody } from "@/lib/validation.server";
import {
  mobileJson,
  mobileOptions,
  resolveMobileBearerUser,
} from "@/lib/mobile-auth.server";

export const Route = createFileRoute("/api/mobile/payments")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => mobileOptions(request),
      POST: async ({ request }) => {
        const authUser = await resolveMobileBearerUser(request);
        if (!authUser) {
          return mobileJson({ error: "Authentication required" }, 401, request);
        }

        const parsed = await parseStrictJsonBody(request, MobilePaymentsBodySchema);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;

        const clientIp = getClientIpAddress(request);
        const corsHeaders = buildStrictCorsHeaders(request, ["POST", "OPTIONS"]);
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        if (body.action === "initiate") {
          const [ipLimit, userLimit] = await Promise.all([
            checkRateLimit("payment_initiate_ip", clientIp),
            checkRateLimit("payment_initiate_user", authUser.userId),
          ]);
          if (!ipLimit.allowed) {
            return buildRateLimitedResponse(
              ipLimit,
              corsHeaders,
              "Too many payment attempts from this network. Please wait before trying again.",
            );
          }
          if (!userLimit.allowed) {
            return buildRateLimitedResponse(
              userLimit,
              corsHeaders,
              "Too many payment attempts on this account. Please wait a few minutes before retrying.",
            );
          }

          const phone = normaliseUgPhone(body.phone);
          if (!phone) {
            return mobileJson(
              { error: "Enter a valid MTN or Airtel Uganda number, e.g. 0772 123456" },
              400,
              request,
            );
          }

          const { MarzPayError, isDefinitiveMarzPayRejection, marzCollect, marzpayConfigured } =
            await import("@/lib/marzpay.server");
          if (!marzpayConfigured()) {
            return mobileJson(
              { error: "Mobile money payments are not configured on the server yet." },
              503,
              request,
            );
          }

          const { data: plan } = await supabaseAdmin
            .from("subscription_plans")
            .select("*")
            .eq("code", body.planCode)
            .eq("active", true)
            .maybeSingle();
          if (!plan) {
            return mobileJson({ error: "Selected subscription plan was not found" }, 404, request);
          }

          const pendingCutoffIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
          const { data: existingPending } = await supabaseAdmin
            .from("payments")
            .select("id, reference, amount_ugx")
            .eq("user_id", authUser.userId)
            .eq("plan_id", plan.id)
            .eq("status", "pending")
            .gte("created_at", pendingCutoffIso)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (existingPending) {
            return mobileJson(
              {
                paymentId: existingPending.id,
                reference: existingPending.reference,
                amountUgx: existingPending.amount_ugx,
                planName: plan.name,
                status: "pending",
                reused: true,
              },
              200,
              request,
            );
          }

          const {
            getActiveUserDiscountPromoServer,
            releaseReservedDiscountPromoServer,
            reserveDiscountPromoForPaymentServer,
          } = await import("@/lib/promo.server");
          const { computeDiscountedUgxPrice } = await import("@/lib/promo-rules");
          const candidatePromo = await getActiveUserDiscountPromoServer(authUser.userId).catch(() => null);

          const reference = crypto.randomUUID();
          const { data: payment, error } = await supabaseAdmin
            .from("payments")
            .insert({
              user_id: authUser.userId,
              plan_id: plan.id,
              amount_ugx: plan.price_ugx,
              phone,
              reference,
              status: "pending",
            })
            .select("*")
            .single();

          if (error || !payment) {
            return mobileJson({ error: "Could not start payment" }, 500, request);
          }

          let discountPromo: typeof candidatePromo = null;
          if (candidatePromo) {
            const reserved = await reserveDiscountPromoForPaymentServer(
              candidatePromo.redemptionId,
              payment.id,
            );
            if (reserved) discountPromo = candidatePromo;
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

          const origin = getPublicSiteOrigin(request);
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
            const msg = sanitizeServerError(e, "Payment request failed");
            const raw = e instanceof MarzPayError ? e.raw : null;
            if (isDefinitiveMarzPayRejection(e)) {
              await supabaseAdmin
                .from("payments")
                .update({ status: "failed", failure_reason: msg, raw })
                .eq("id", payment.id);
              if (discountPromo) {
                await releaseReservedDiscountPromoServer(
                  discountPromo.redemptionId,
                  payment.id,
                ).catch(() => {});
              }
              return mobileJson(
                { error: "Payment request could not be completed. Please try again." },
                400,
                request,
              );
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
            return mobileJson(
              {
                paymentId: payment.id,
                reference: payment.reference,
                amountUgx: chargeAmountUgx,
                planName: plan.name,
                status: "pending",
                pendingVerification: true,
              },
              202,
              request,
            );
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

          return mobileJson(
            {
              paymentId: payment.id,
              reference: payment.reference,
              amountUgx: chargeAmountUgx,
              planName: plan.name,
              status: "pending",
            },
            200,
            request,
          );
        }

        if (body.action === "status") {
          const statusLimit = await checkRateLimit("payment_status", `${clientIp}:${authUser.userId}`);
          if (!statusLimit.allowed) {
            return buildRateLimitedResponse(statusLimit, corsHeaders);
          }

          // Strict ownership verification (prevents IDOR across users' payment records)
          const { data: p } = await supabaseAdmin
            .from("payments")
            .select("id, user_id, status, failure_reason")
            .eq("id", body.paymentId)
            .eq("user_id", authUser.userId)
            .maybeSingle();
          if (!p) {
            return mobileJson({ error: "Payment not found" }, 404, request);
          }
          if (p.status !== "pending") {
            return mobileJson({ status: p.status, reason: p.failure_reason }, 200, request);
          }

          const { settlePayment } = await import("@/lib/payment-settle.server");
          try {
            const status = await settlePayment(p.id);
            return mobileJson({ status, reason: null }, 200, request);
          } catch {
            return mobileJson({ status: "pending", reason: null }, 200, request);
          }
        }

        if (body.action === "cancel") {
          const { error } = await supabaseAdmin
            .from("subscriptions")
            .update({ cancelled_at: new Date().toISOString() })
            .eq("user_id", authUser.userId)
            .gt("expires_at", new Date().toISOString())
            .is("cancelled_at", null);
          if (error) {
            return mobileJson(
              { error: "Couldn't cancel subscription. Please try again." },
              500,
              request,
            );
          }
          return mobileJson({ ok: true }, 200, request);
        }

        return mobileJson({ error: "Unsupported payments action" }, 400, request);
      },
    },
  },
});
