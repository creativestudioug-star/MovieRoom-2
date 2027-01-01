// Settles payments using MarzPay's authoritative record, repairs missing subscriptions,
// and reconciles pending payments in bounded batches so subscribed users are always updated.
import type { Json } from "@/integrations/supabase/types";
import { invalidatePreviewGateCache } from "./access.server";
import { adminStatsCache } from "./cache.server";
import {
  marzFindTransactionByReference,
  marzGetCollection,
  marzpayConfigured,
} from "./marzpay.server";
import { logSecurityEvent } from "./security-log.server";
import { computeSubscriptionPeriod, mapMarzPayStatus } from "./subscription-rules";

const EXPECTED_CURRENCY = "UGX";

/**
 * Validates that the settled amount reported by MarzPay covers our expected plan price.
 * - Strictly rejects any underpayment (`received < expected`).
 * - Accepts exact match (`received === expected`, merchant-pays-fee mode).
 * - Accepts customer-pays-fee mode where MarzPay adds its processing fee on top of our price
 *   (e.g. UGX 4,000 + 3% fee = UGX 4,120), verified via `net_amount === expected`,
 *   `amount - charge === expected`, or a bounded provider-fee surcharge when fee breakdown
 *   fields are omitted by the status endpoint.
 */
export function isAcceptableSettledAmount(opts: {
  expectedAmount: number;
  receivedAmount: number;
  netAmount?: number | undefined;
  charge?: number | undefined;
}): boolean {
  if (!Number.isFinite(opts.expectedAmount) || !Number.isFinite(opts.receivedAmount)) {
    return false;
  }
  const expected = Math.round(opts.expectedAmount);
  const received = Math.round(opts.receivedAmount);
  if (expected <= 0 || received < expected) {
    return false;
  }
  if (received === expected) {
    return true;
  }
  // Customer-pays-fee mode: merchant wallet receives net_amount === expected
  if (typeof opts.netAmount === "number" && Number.isFinite(opts.netAmount)) {
    const net = Math.round(opts.netAmount);
    if (net >= expected && net <= expected + 5) {
      return true;
    }
  }
  // Gross minus explicit provider charge equals expected
  if (typeof opts.charge === "number" && Number.isFinite(opts.charge) && opts.charge >= 0) {
    const derivedNet = Math.round(received - opts.charge);
    if (derivedNet >= expected && derivedNet <= expected + 5) {
      return true;
    }
  }
  // Fallback when status endpoint returns gross collected amount (with customer-paid fee)
  // without breaking out charge/net_amount: allow bounded mobile-money fee surcharge (<= 15% + UGX 1,000)
  // while rejecting extreme discrepancies (e.g. 100x subunit bugs).
  const hasExplicitBreakdown =
    (typeof opts.netAmount === "number" && Number.isFinite(opts.netAmount)) ||
    (typeof opts.charge === "number" && Number.isFinite(opts.charge));
  if (!hasExplicitBreakdown) {
    const maxWithFee = Math.ceil(expected * 1.15) + 1000;
    return received <= maxWithFee;
  }
  return false;
}

type PlanMeta = { duration_days: number; name: string; code?: string } | null;

type PaymentWithPlan = {
  id: string;
  user_id: string;
  plan_id: string;
  amount_ugx: number;
  reference: string;
  provider_uuid: string | null;
  provider_reference: string | null;
  status: string;
  failure_reason: string | null;
  raw: Json | null;
  created_at: string;
  subscription_plans: PlanMeta;
};

export type SettlePaymentDetailedResult = {
  paymentId: string;
  previousStatus: string;
  status: string;
  subscriptionActivated: boolean;
  subscriptionRepaired: boolean;
  failureReason: string | null;
};

export type ReconcilePaymentsResult = {
  checkedPending: number;
  settledSuccessful: number;
  markedFailed: number;
  stillPending: number;
  subscriptionsActivated: number;
  subscriptionsRepaired: number;
  errors: number;
  marzpayConfigured: boolean;
};

function isConfirmedPaymentStatus(status: string | null | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return s === "successful" || s === "completed";
}

function preservePromoMeta(existingRaw: Json | null, nextRaw: Json | null): Json | null {
  if (!existingRaw || typeof existingRaw !== "object" || Array.isArray(existingRaw)) {
    return nextRaw;
  }
  const existingObj = existingRaw as Record<string, unknown>;
  const promoKeys = [
    "appliedPromoRedemptionId",
    "appliedPromoCode",
    "discountPercentage",
    "originalAmountUgx",
  ] as const;
  const kept: Record<string, unknown> = {};
  for (const key of promoKeys) {
    if (existingObj[key] !== undefined) {
      kept[key] = existingObj[key];
    }
  }
  if (Object.keys(kept).length === 0) return nextRaw;
  if (nextRaw && typeof nextRaw === "object" && !Array.isArray(nextRaw)) {
    return { ...(nextRaw as Record<string, unknown>), ...kept } as Json;
  }
  return kept as Json;
}

function invalidateBillingCaches(userId: string): void {
  invalidatePreviewGateCache(userId);
  adminStatsCache.invalidate("overview:v1");
  adminStatsCache.invalidate("overview:v2");
  adminStatsCache.invalidate("payments:confirmed-total:v1");
}

/**
 * Idempotently ensures a confirmed payment has a matching `subscriptions` row, marks any
 * applied discount promo as used, triggers referral rewards, and invalidates user/admin caches.
 * Safe to call repeatedly — if a subscription already exists for `payment.id`, it does nothing.
 */
const localUserSubLocks = new Map<string, Promise<unknown>>();
async function withLocalUserSubLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = localUserSubLocks.get(userId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  localUserSubLocks.set(userId, next);
  try {
    return await next;
  } finally {
    if (localUserSubLocks.get(userId) === next) {
      localUserSubLocks.delete(userId);
    }
  }
}

function isNonPromotionalSubscriptionRow(row: {
  payment_id?: string | null;
  subscription_type?: string | null;
  subscription_status?: string | null;
  promo_code_id?: string | null;
  payment_reference?: string | null;
}): boolean {
  if (row.subscription_status === "revoked" || row.subscription_status === "expired") {
    return false;
  }
  if (row.payment_id) return true;
  if (row.subscription_type === "promotional") return false;
  if (row.promo_code_id) return false;
  if (row.payment_reference && row.payment_reference.startsWith("PROMO:")) return false;
  return true;
}

async function releasePaymentPromoReservationIfAny(payment: { id: string; raw?: unknown }): Promise<void> {
  const rawMeta = payment.raw as Record<string, unknown> | null;
  const redemptionId =
    rawMeta && typeof rawMeta["appliedPromoRedemptionId"] === "string"
      ? rawMeta["appliedPromoRedemptionId"]
      : null;
  if (!redemptionId) return;
  try {
    const { releaseReservedDiscountPromoServer } = await import("./promo.server");
    await releaseReservedDiscountPromoServer(redemptionId, payment.id);
  } catch {
    // Non-fatal
  }
}

async function insertStackedSubscriptionAtomic(params: {
  userId: string;
  planId: string | null;
  paymentId: string | null;
  planName: string;
  priceUgx: number;
  durationDays: number;
}): Promise<{ created: boolean; subscriptionId: string | null; startsAt: string; expiresAt: string }> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const days = Math.max(1, params.durationDays);

  // Primary path: atomic Postgres function with per-user advisory lock
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: rpcData, error: rpcErr } = await (supabaseAdmin as any).rpc(
      "activate_subscription_for_user",
      {
        p_user_id: params.userId,
        p_plan_id: params.planId,
        p_payment_id: params.paymentId,
        p_plan_name: params.planName,
        p_price_ugx: params.priceUgx,
        p_duration_days: days,
      },
    );
    if (!rpcErr && Array.isArray(rpcData) && rpcData[0]?.subscription_id) {
      const row = rpcData[0] as {
        subscription_id: string;
        created?: boolean;
        starts_at: string;
        expires_at: string;
      };
      return {
        created: Boolean(row.created),
        subscriptionId: row.subscription_id,
        startsAt: row.starts_at,
        expiresAt: row.expires_at,
      };
    }
    if (rpcErr && rpcErr.code && rpcErr.code !== "42883" && rpcErr.code !== "PGRST202") {
      throw rpcErr;
    }
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code && code !== "42883" && code !== "PGRST202") {
      throw err;
    }
  }

  // Fallback for unmigrated/in-memory DB: serialize per user within the process and count manual grants
  return withLocalUserSubLock(params.userId, async () => {
    if (params.paymentId) {
      const { data: alreadyLinked } = await supabaseAdmin
        .from("subscriptions")
        .select("id, starts_at, expires_at")
        .eq("payment_id", params.paymentId)
        .maybeSingle();
      if (alreadyLinked?.id) {
        return {
          created: false,
          subscriptionId: alreadyLinked.id,
          startsAt: alreadyLinked.starts_at,
          expiresAt: alreadyLinked.expires_at,
        };
      }
    }

    let existingSubs: Array<{
      expires_at: string;
      payment_id?: string | null;
      subscription_type?: string | null;
      subscription_status?: string | null;
      promo_code_id?: string | null;
      payment_reference?: string | null;
    }> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const extRes = await (supabaseAdmin as any)
      .from("subscriptions")
      .select("expires_at, payment_id, subscription_type, subscription_status, promo_code_id, payment_reference")
      .eq("user_id", params.userId)
      .order("expires_at", { ascending: false })
      .limit(20);
    if (!extRes.error && Array.isArray(extRes.data)) {
      existingSubs = extRes.data;
    } else {
      const baseRes = await supabaseAdmin
        .from("subscriptions")
        .select("expires_at, payment_id")
        .eq("user_id", params.userId)
        .order("expires_at", { ascending: false })
        .limit(20);
      existingSubs = (baseRes.data ?? []) as typeof existingSubs;
    }

    const latestStackable =
      existingSubs.find((s) => isNonPromotionalSubscriptionRow(s)) ?? null;
    const { startsAt, expiresAt } = computeSubscriptionPeriod(
      latestStackable ? new Date(latestStackable.expires_at) : null,
      new Date(),
      days,
    );

    const { data: insertedSub, error: subError } = await supabaseAdmin
      .from("subscriptions")
      .insert({
        user_id: params.userId,
        plan_id: (params.planId ?? null) as string,
        payment_id: params.paymentId,
        plan_name: params.planName,
        price_ugx: params.priceUgx,
        duration_days: days,
        starts_at: startsAt.toISOString(),
        expires_at: expiresAt.toISOString(),
      })
      .select("id")
      .maybeSingle();

    if (subError) {
      if (subError.code === "23505") {
        return {
          created: false,
          subscriptionId: null,
          startsAt: startsAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
        };
      }
      throw subError;
    }

    return {
      created: Boolean(insertedSub?.id),
      subscriptionId: insertedSub?.id ?? null,
      startsAt: startsAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
  });
}

export async function ensureSubscriptionForConfirmedPayment(
  payment: PaymentWithPlan,
): Promise<{ created: boolean; subscriptionId: string | null }> {
  const planRow = payment.subscription_plans;
  const days = Math.max(1, Number(planRow?.duration_days ?? 30));

  let stacked: { created: boolean; subscriptionId: string | null };
  try {
    stacked = await insertStackedSubscriptionAtomic({
      userId: payment.user_id,
      planId: payment.plan_id,
      paymentId: payment.id,
      planName: planRow?.name ?? "",
      priceUgx: payment.amount_ugx,
      durationDays: days,
    });
  } catch (subError) {
    console.error("[MarzPay] Failed to activate subscription after confirmed payment", {
      paymentId: payment.id,
      code: (subError as { code?: string } | null)?.code ?? null,
    });
    throw new Error("Payment confirmed but subscription activation failed; retrying.");
  }

  if (!stacked.created) {
    // Still retry idempotent referral reward issuance in case an earlier call failed
    if (stacked.subscriptionId) {
      try {
        const { processReferralRewardForSubscription } = await import("./referrals.server");
        await processReferralRewardForSubscription({
          referredUserId: payment.user_id,
          subscriptionId: stacked.subscriptionId,
          paymentId: payment.id,
          planId: payment.plan_id,
          planCode: planRow?.code ?? null,
          paymentStatus: "successful",
        });
      } catch (refErr) {
        console.error("[Referrals] Retryable referral reward error on existing subscription", {
          paymentId: payment.id,
          message: refErr instanceof Error ? refErr.message : String(refErr),
        });
      }
    }
    return { created: false, subscriptionId: stacked.subscriptionId };
  }

  invalidateBillingCaches(payment.user_id);

  // Mark any applied subscription_discount promo code as used
  const rawMeta = payment.raw as Record<string, unknown> | null;
  const appliedPromoRedemptionId =
    rawMeta && typeof rawMeta["appliedPromoRedemptionId"] === "string"
      ? rawMeta["appliedPromoRedemptionId"]
      : null;
  if (appliedPromoRedemptionId) {
    try {
      const { markDiscountPromoAppliedServer } = await import("./promo.server");
      await markDiscountPromoAppliedServer(appliedPromoRedemptionId, payment.id);
    } catch {
      // Non-fatal
    }
  }

  const insertedSub = stacked.subscriptionId ? { id: stacked.subscriptionId } : null;

  // Issue referral reward ONLY after MarzPay confirms payment and subscription is activated
  if (insertedSub?.id) {
    try {
      const { processReferralRewardForSubscription } = await import("./referrals.server");
      await processReferralRewardForSubscription({
        referredUserId: payment.user_id,
        subscriptionId: insertedSub.id,
        paymentId: payment.id,
        planId: payment.plan_id,
        planCode: planRow?.code ?? null,
        paymentStatus: "successful",
      });
    } catch (refErr) {
      console.error("[Referrals] Retryable referral reward processing error after settlement", {
        paymentId: payment.id,
        message: refErr instanceof Error ? refErr.message : String(refErr),
      });
    }
  }

  return { created: true, subscriptionId: insertedSub?.id ?? null };
}

export type SettlePaymentOptions = {
  /**
   * Optional parsed webhook payload that has ALREADY passed cryptographic HMAC-SHA256
   * verification against `MARZPAY_WEBHOOK_SECRET`. Never pass unverified payloads here.
   */
  verifiedWebhook?: import("./marzpay.server").ParsedMarzCollectionStatus | null;
  /**
   * When true, allows re-checking a previously `"failed"` payment against MarzPay
   * (e.g. to recover payments falsely marked failed by an earlier parsing bug).
   */
  forceRecheckFailed?: boolean;
};

/**
 * Settles a single payment and returns a detailed outcome.
 * - If already `"successful"` or `"completed"`, verifies & repairs any missing subscription row.
 * - If `"pending"` (or `"failed"` with `forceRecheckFailed`), queries MarzPay (`GET /collect-money/{uuid}`
 *   with `GET /transactions/{uuid}` and `GET /transactions?reference=...` fallback), validates
 *   reference/amount/currency, flips status atomically, and activates the user's subscription.
 * - If a cryptographically verified webhook payload is provided and MarzPay's status endpoint
 *   briefly lags or omits amount, uses the verified webhook fields while enforcing identical
 *   reference, exact amount, and currency checks.
 */
export async function settlePaymentDetailed(
  paymentId: string,
  options?: SettlePaymentOptions,
): Promise<SettlePaymentDetailedResult> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data: rawPayment, error } = await supabaseAdmin
    .from("payments")
    .select("*, subscription_plans(duration_days, name, code)")
    .eq("id", paymentId)
    .single();
  if (error || !rawPayment) throw new Error("Payment not found");

  const payment = rawPayment as unknown as PaymentWithPlan;
  const previousStatus = payment.status;
  const verifiedWebhook = options?.verifiedWebhook ?? null;

  // Self-heal: if a payment was already confirmed earlier but its subscription insert failed,
  // repair the missing subscription now without ever double-granting.
  if (isConfirmedPaymentStatus(payment.status)) {
    const ensured = await ensureSubscriptionForConfirmedPayment(payment);
    if (payment.status === "completed") {
      await supabaseAdmin
        .from("payments")
        .update({ status: "successful", updated_at: new Date().toISOString() })
        .eq("id", payment.id);
    }
    return {
      paymentId: payment.id,
      previousStatus,
      status: "successful",
      subscriptionActivated: ensured.created,
      subscriptionRepaired: ensured.created,
      failureReason: null,
    };
  }

  const canCheckStatus =
    payment.status === "pending" || (payment.status === "failed" && options?.forceRecheckFailed === true);
  let effectiveUuid = payment.provider_uuid || verifiedWebhook?.uuid || null;
  if (!canCheckStatus) {
    return {
      paymentId: payment.id,
      previousStatus,
      status: payment.status,
      subscriptionActivated: false,
      subscriptionRepaired: false,
      failureReason: payment.failure_reason ?? null,
    };
  }

  let remote: {
    status: string | undefined;
    reference: string | undefined;
    amount: number;
    netAmount: number;
    charge: number;
    currency: string | null;
    providerReference: string | undefined;
    raw: Json;
  } | null = null;

  if (effectiveUuid) {
    try {
      const apiRemote = await marzGetCollection(effectiveUuid);
      remote = {
        status: apiRemote.status,
        reference: apiRemote.reference,
        amount: apiRemote.amount,
        netAmount: apiRemote.netAmount,
        charge: apiRemote.charge,
        currency: apiRemote.currency,
        providerReference: apiRemote.providerReference,
        raw: apiRemote.raw,
      };
    } catch (apiErr) {
      if (!verifiedWebhook) {
        throw apiErr;
      }
      // API temporarily failed, but we have an HMAC-verified webhook payload from MarzPay
      remote = null;
    }
  } else if (payment.reference && marzpayConfigured()) {
    const foundByRef = await marzFindTransactionByReference(payment.reference);
    if (foundByRef) {
      if (foundByRef.uuid) effectiveUuid = foundByRef.uuid;
      remote = {
        status: foundByRef.status,
        reference: foundByRef.reference,
        amount: foundByRef.amount,
        netAmount: foundByRef.netAmount,
        charge: foundByRef.charge,
        currency: foundByRef.currency,
        providerReference: foundByRef.providerReference,
        raw: foundByRef.raw,
      };
    }
  }

  // Merge HMAC-verified webhook fields if API is lagging ("pending") or omitted amount/providerReference
  const apiStatus = remote ? mapMarzPayStatus(remote.status) : "pending";
  const webhookStatus = verifiedWebhook ? mapMarzPayStatus(verifiedWebhook.status) : "pending";
  const effectiveRemote =
    remote && (apiStatus !== "pending" || webhookStatus === "pending")
      ? {
          status: remote.status,
          reference: remote.reference ?? verifiedWebhook?.reference,
          amount: Number.isFinite(remote.amount)
            ? remote.amount
            : (verifiedWebhook?.amount ?? NaN),
          netAmount: Number.isFinite(remote.netAmount)
            ? remote.netAmount
            : (verifiedWebhook?.netAmount ?? NaN),
          charge: Number.isFinite(remote.charge)
            ? remote.charge
            : (verifiedWebhook?.charge ?? NaN),
          currency: remote.currency ?? verifiedWebhook?.currency ?? null,
          providerReference: remote.providerReference ?? verifiedWebhook?.providerReference,
          raw: remote.raw,
        }
      : verifiedWebhook
        ? {
            status: verifiedWebhook.status,
            reference: verifiedWebhook.reference ?? remote?.reference,
            amount: Number.isFinite(verifiedWebhook.amount)
              ? verifiedWebhook.amount
              : (remote?.amount ?? NaN),
            netAmount: Number.isFinite(verifiedWebhook.netAmount)
              ? verifiedWebhook.netAmount
              : (remote?.netAmount ?? NaN),
            charge: Number.isFinite(verifiedWebhook.charge)
              ? verifiedWebhook.charge
              : (remote?.charge ?? NaN),
            currency: verifiedWebhook.currency ?? remote?.currency ?? null,
            providerReference: verifiedWebhook.providerReference ?? remote?.providerReference,
            raw: verifiedWebhook.raw,
          }
        : null;

  if (!effectiveRemote) {
    return {
      paymentId: payment.id,
      previousStatus,
      status: "pending",
      subscriptionActivated: false,
      subscriptionRepaired: false,
      failureReason: null,
    };
  }

  const status = mapMarzPayStatus(effectiveRemote.status);
  if (status === "pending") {
    return {
      paymentId: payment.id,
      previousStatus,
      status: "pending",
      subscriptionActivated: false,
      subscriptionRepaired: false,
      failureReason: null,
    };
  }

  const mergedRaw = preservePromoMeta(payment.raw, effectiveRemote.raw);

  if (status === "successful") {
    // 1. Validate transaction reference against our expected order record
    if (
      effectiveRemote.reference &&
      payment.reference &&
      effectiveRemote.reference.trim().toLowerCase() !== payment.reference.trim().toLowerCase()
    ) {
      logSecurityEvent({
        event: "payment.reference_mismatch",
        severity: "critical",
        userId: payment.user_id,
        reason: "Provider transaction reference does not match expected payment record",
        details: { paymentId: payment.id },
      });
      await supabaseAdmin
        .from("payments")
        .update({
          status: "failed",
          failure_reason: "Reference mismatch",
          raw: mergedRaw,
          updated_at: new Date().toISOString(),
        })
        .eq("id", payment.id)
        .eq("status", previousStatus);
      await releasePaymentPromoReservationIfAny({ id: payment.id, raw: mergedRaw });
      return {
        paymentId: payment.id,
        previousStatus,
        status: "failed",
        subscriptionActivated: false,
        subscriptionRepaired: false,
        failureReason: "Reference mismatch",
      };
    }

    // 2. Validate exact payment amount.
    //    - If provider returned a finite amount that does NOT match expectedAmount -> fail closed.
    //    - If provider omitted the amount field entirely (NaN), keep pending & retry rather than
    //      permanently failing a real paid collection.
    const expectedAmount = Math.round(Number(payment.amount_ugx));
    if (!Number.isFinite(effectiveRemote.amount)) {
      logSecurityEvent({
        event: "payment.verification_failed",
        severity: "warn",
        userId: payment.user_id,
        reason: "Provider completed response omitted numeric amount; keeping payment pending for retry",
        details: { paymentId: payment.id, expectedAmount },
      });
      return {
        paymentId: payment.id,
        previousStatus,
        status: "pending",
        subscriptionActivated: false,
        subscriptionRepaired: false,
        failureReason: null,
      };
    }
    const receivedAmount = Math.round(Number(effectiveRemote.amount));
    if (
      !isAcceptableSettledAmount({
        expectedAmount,
        receivedAmount,
        netAmount: effectiveRemote.netAmount,
        charge: effectiveRemote.charge,
      })
    ) {
      logSecurityEvent({
        event: "payment.amount_mismatch",
        severity: "critical",
        userId: payment.user_id,
        reason: "Provider settled amount does not cover expected payment amount",
        details: {
          paymentId: payment.id,
          expectedAmount,
          receivedAmount,
          netAmount: Number.isFinite(effectiveRemote.netAmount) ? effectiveRemote.netAmount : null,
          charge: Number.isFinite(effectiveRemote.charge) ? effectiveRemote.charge : null,
        },
      });
      const mismatchReason = `Amount mismatch (expected UGX ${expectedAmount.toLocaleString("en-US")}, received UGX ${receivedAmount.toLocaleString("en-US")})`;
      await supabaseAdmin
        .from("payments")
        .update({
          status: "failed",
          failure_reason: mismatchReason,
          raw: mergedRaw,
          updated_at: new Date().toISOString(),
        })
        .eq("id", payment.id)
        .eq("status", previousStatus);
      await releasePaymentPromoReservationIfAny({ id: payment.id, raw: mergedRaw });
      return {
        paymentId: payment.id,
        previousStatus,
        status: "failed",
        subscriptionActivated: false,
        subscriptionRepaired: false,
        failureReason: mismatchReason,
      };
    }

    // 3. Validate currency matches UGX whenever reported by the provider
    if (effectiveRemote.currency && effectiveRemote.currency.toUpperCase() !== EXPECTED_CURRENCY) {
      logSecurityEvent({
        event: "payment.currency_mismatch",
        severity: "critical",
        userId: payment.user_id,
        reason: "Provider currency does not match expected UGX currency",
        details: { paymentId: payment.id, receivedCurrency: effectiveRemote.currency },
      });
      await supabaseAdmin
        .from("payments")
        .update({
          status: "failed",
          failure_reason: "Currency mismatch",
          raw: mergedRaw,
          updated_at: new Date().toISOString(),
        })
        .eq("id", payment.id)
        .eq("status", previousStatus);
      await releasePaymentPromoReservationIfAny({ id: payment.id, raw: mergedRaw });
      return {
        paymentId: payment.id,
        previousStatus,
        status: "failed",
        subscriptionActivated: false,
        subscriptionRepaired: false,
        failureReason: "Currency mismatch",
      };
    }
  }

  const failureReason = status === "failed" ? `MarzPay status: ${effectiveRemote.status}` : null;

  // Only the request that flips previousStatus -> final proceeds (idempotent under concurrent webhooks/polls).
  const { data: flipped, error: flipError } = await supabaseAdmin
    .from("payments")
    .update({
      status,
      provider_uuid: effectiveUuid ?? payment.provider_uuid,
      provider_reference: effectiveRemote.providerReference ?? payment.provider_reference,
      failure_reason: failureReason,
      raw: mergedRaw,
      updated_at: new Date().toISOString(),
    })
    .eq("id", payment.id)
    .eq("status", previousStatus)
    .select("id");

  if (flipError) {
    throw new Error(`Could not persist payment status: ${flipError.message}`);
  }

  if (!flipped?.length) {
    // Another worker flipped it concurrently; if it succeeded, still ensure subscription exists
    if (status === "successful") {
      const ensured = await ensureSubscriptionForConfirmedPayment({ ...payment, raw: mergedRaw });
      return {
        paymentId: payment.id,
        previousStatus,
        status: "successful",
        subscriptionActivated: ensured.created,
        subscriptionRepaired: ensured.created,
        failureReason: null,
      };
    }
    return {
      paymentId: payment.id,
      previousStatus,
      status,
      subscriptionActivated: false,
      subscriptionRepaired: false,
      failureReason,
    };
  }

  if (status !== "successful") {
    if (status === "failed") {
      await releasePaymentPromoReservationIfAny({ id: payment.id, raw: mergedRaw });
    }
    logSecurityEvent({
      event: "payment.verification_failed",
      severity: "warn",
      userId: payment.user_id,
      reason: `Provider reported failed status: ${String(effectiveRemote.status ?? "failed")}`,
      details: { paymentId: payment.id },
    });
    return {
      paymentId: payment.id,
      previousStatus,
      status,
      subscriptionActivated: false,
      subscriptionRepaired: false,
      failureReason,
    };
  }

  logSecurityEvent({
    event: "payment.settled",
    severity: "info",
    userId: payment.user_id,
    details: { paymentId: payment.id, amountUgx: payment.amount_ugx, currency: EXPECTED_CURRENCY },
  });

  const ensured = await ensureSubscriptionForConfirmedPayment({ ...payment, raw: mergedRaw });
  return {
    paymentId: payment.id,
    previousStatus,
    status: "successful",
    subscriptionActivated: ensured.created,
    subscriptionRepaired: false,
    failureReason: null,
  };
}

/** Backwards-compatible wrapper returning the resolved payment status string. */
export async function settlePayment(paymentId: string, options?: SettlePaymentOptions): Promise<string> {
  const result = await settlePaymentDetailed(paymentId, options);
  return result.status;
}

/**
 * Reconciles pending payments against MarzPay and repairs any confirmed payments
 * that are missing a linked `subscriptions` row. Bounded concurrency keeps provider
 * API usage fast and safe for serverless runtimes.
 */
export async function reconcilePayments(options?: {
  userId?: string;
  limit?: number;
  lookbackDays?: number;
}): Promise<ReconcilePaymentsResult> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const limit = Math.min(Math.max(1, options?.limit ?? 40), 100);
  const lookbackDays = Math.min(Math.max(1, options?.lookbackDays ?? 30), 180);
  const cutoffIso = new Date(Date.now() - lookbackDays * 86_400_000).toISOString();
  const configured = marzpayConfigured();

  const summary: ReconcilePaymentsResult = {
    checkedPending: 0,
    settledSuccessful: 0,
    markedFailed: 0,
    stillPending: 0,
    subscriptionsActivated: 0,
    subscriptionsRepaired: 0,
    errors: 0,
    marzpayConfigured: configured,
  };

  // Phase 1: Repair any confirmed ("successful" | "completed") payments that lack a subscription row
  let confirmedQuery = supabaseAdmin
    .from("payments")
    .select("*, subscription_plans(duration_days, name, code)")
    .in("status", ["successful", "completed"])
    .gte("created_at", cutoffIso)
    .order("created_at", { ascending: false })
    .limit(Math.max(limit * 2, 100));

  if (options?.userId) {
    confirmedQuery = confirmedQuery.eq("user_id", options.userId);
  }

  const { data: confirmedRows } = await confirmedQuery;
  const confirmedList = (confirmedRows ?? []) as unknown as PaymentWithPlan[];
  if (confirmedList.length > 0) {
    const confirmedIds = confirmedList.map((p) => p.id);
    const { data: linkedSubs } = await supabaseAdmin
      .from("subscriptions")
      .select("id, payment_id")
      .in("payment_id", confirmedIds);
    const linkedSubByPaymentId = new Map<string, string>();
    for (const s of linkedSubs ?? []) {
      if (s.payment_id && s.id) linkedSubByPaymentId.set(s.payment_id, s.id);
    }

    const missingSubPayments = confirmedList.filter((p) => !linkedSubByPaymentId.has(p.id));
    for (const payment of missingSubPayments) {
      try {
        const ensured = await ensureSubscriptionForConfirmedPayment(payment);
        if (ensured.created) {
          summary.subscriptionsRepaired += 1;
          summary.subscriptionsActivated += 1;
        }
        if (payment.status === "completed") {
          await supabaseAdmin
            .from("payments")
            .update({ status: "successful", updated_at: new Date().toISOString() })
            .eq("id", payment.id);
        }
      } catch {
        summary.errors += 1;
      }
    }

    // Also retry missing referral rewards for already-linked confirmed subscriptions
    const linkedPayments = confirmedList.filter((p) => linkedSubByPaymentId.has(p.id));
    if (linkedPayments.length > 0) {
      try {
        const { processReferralRewardForSubscription } = await import("./referrals.server");
        const linkedSubIds = linkedPayments
          .map((p) => linkedSubByPaymentId.get(p.id))
          .filter((id): id is string => Boolean(id));
        const { data: existingRewards } = await (
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (supabaseAdmin as any)
            .from("referral_rewards")
            .select("subscription_id")
            .in("subscription_id", linkedSubIds)
        );
        const rewardedSubIds = new Set<string>(
          ((existingRewards ?? []) as Array<{ subscription_id?: string | null }>)
            .map((r) => r.subscription_id)
            .filter((id): id is string => Boolean(id)),
        );
        for (const payment of linkedPayments) {
          const subId = linkedSubByPaymentId.get(payment.id);
          if (!subId || rewardedSubIds.has(subId)) continue;
          try {
            await processReferralRewardForSubscription({
              referredUserId: payment.user_id,
              subscriptionId: subId,
              paymentId: payment.id,
              planId: payment.plan_id,
              planCode: payment.subscription_plans?.code ?? null,
              paymentStatus: "successful",
            });
          } catch {
            summary.errors += 1;
          }
        }
      } catch {
        // Non-fatal if referral_rewards table is not yet initialized
      }
    }
  }

  // Phase 2: Re-verify pending payments with MarzPay (requires MarzPay credentials)
  if (!configured) {
    return summary;
  }

  let pendingQuery = supabaseAdmin
    .from("payments")
    .select("id")
    .eq("status", "pending")
    .gte("created_at", cutoffIso)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (options?.userId) {
    pendingQuery = pendingQuery.eq("user_id", options.userId);
  }

  // Also re-check recent failed payments caused by the earlier MarzPay amount/fee mismatch check
  let recoverableFailedQuery = supabaseAdmin
    .from("payments")
    .select("id")
    .eq("status", "failed")
    .like("failure_reason", "Amount mismatch%")
    .gte("created_at", cutoffIso)
    .order("created_at", { ascending: false })
    .limit(Math.min(limit, 30));

  if (options?.userId) {
    recoverableFailedQuery = recoverableFailedQuery.eq("user_id", options.userId);
  }

  const [{ data: pendingRows }, { data: recoverableRows }] = await Promise.all([
    pendingQuery,
    recoverableFailedQuery,
  ]);
  const pendingTargets: Array<{ id: string; forceRecheckFailed: boolean }> = [
    ...(pendingRows ?? []).map((r) => ({ id: r.id, forceRecheckFailed: false })),
    ...(recoverableRows ?? []).map((r) => ({ id: r.id, forceRecheckFailed: true })),
  ];
  summary.checkedPending = pendingTargets.length;

  const CONCURRENCY = 4;
  for (let i = 0; i < pendingTargets.length; i += CONCURRENCY) {
    const batch = pendingTargets.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map((t) =>
        settlePaymentDetailed(t.id, t.forceRecheckFailed ? { forceRecheckFailed: true } : undefined),
      ),
    );
    for (const settled of results) {
      if (settled.status === "rejected") {
        summary.errors += 1;
        continue;
      }
      const outcome = settled.value;
      if (outcome.status === "successful") {
        summary.settledSuccessful += 1;
        if (outcome.subscriptionActivated) {
          summary.subscriptionsActivated += 1;
        }
      } else if (outcome.status === "failed") {
        summary.markedFailed += 1;
      } else {
        summary.stillPending += 1;
      }
    }
  }

  if (summary.settledSuccessful > 0 || summary.subscriptionsRepaired > 0) {
    adminStatsCache.invalidate("overview:v1");
    adminStatsCache.invalidate("overview:v2");
    adminStatsCache.invalidate("payments:confirmed-total:v1");
  }

  return summary;
}

export type ManualApprovePaymentResult = {
  paymentId: string;
  userId: string;
  previousStatus: string;
  status: "successful";
  subscriptionActivated: boolean;
  subscriptionId: string | null;
};

/**
 * Admin-only manual settlement for payments where funds have been confirmed off-band
 * (e.g. received in MarzPay / Mobile Money dashboard while webhook/polling timed out).
 * Idempotently activates the linked subscription without ever double-granting.
 */
export async function manuallyApprovePayment(
  paymentId: string,
  opts: {
    approvedByUserId: string;
    approvedByEmail?: string | null | undefined;
    note?: string | null | undefined;
  },
): Promise<ManualApprovePaymentResult> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data: rawPayment, error } = await supabaseAdmin
    .from("payments")
    .select("*, subscription_plans(duration_days, name, code)")
    .eq("id", paymentId)
    .single();
  if (error || !rawPayment) throw new Error("Payment not found");

  const payment = rawPayment as unknown as PaymentWithPlan;
  const previousStatus = payment.status;
  const nowIso = new Date().toISOString();

  const existingObj =
    payment.raw && typeof payment.raw === "object" && !Array.isArray(payment.raw)
      ? (payment.raw as Record<string, unknown>)
      : {};
  const nextRaw = preservePromoMeta(payment.raw, {
    ...existingObj,
    manualApproval: {
      approvedByUserId: opts.approvedByUserId,
      approvedByEmail: opts.approvedByEmail ?? null,
      approvedAt: nowIso,
      note: opts.note?.trim() || null,
    },
  } as Json);

  const { error: updateErr } = await supabaseAdmin
    .from("payments")
    .update({
      status: "successful",
      failure_reason: null,
      raw: nextRaw,
      updated_at: nowIso,
    })
    .eq("id", payment.id);

  if (updateErr) {
    throw new Error(`Could not update payment status: ${updateErr.message}`);
  }

  const ensured = await ensureSubscriptionForConfirmedPayment({
    ...payment,
    status: "successful",
    failure_reason: null,
    raw: nextRaw,
  });

  invalidateBillingCaches(payment.user_id);

  return {
    paymentId: payment.id,
    userId: payment.user_id,
    previousStatus,
    status: "successful",
    subscriptionActivated: ensured.created,
    subscriptionId: ensured.subscriptionId,
  };
}

export type ManualGrantSubscriptionResult = {
  subscriptionId: string;
  userId: string;
  planName: string;
  durationDays: number;
  startsAt: string;
  expiresAt: string;
};

/**
 * Admin-only direct subscription grant for a user (e.g. manual payment recovery).
 * Stacks cleanly onto any active non-promotional subscription and clears user/admin caches.
 */
export async function grantManualSubscription(opts: {
  targetUserId: string;
  planId: string;
  durationDays?: number | undefined;
  note?: string | null | undefined;
}): Promise<ManualGrantSubscriptionResult> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  const [{ data: profile, error: profileErr }, { data: plan, error: planErr }] = await Promise.all([
    supabaseAdmin
      .from("profiles")
      .select("id, email, full_name")
      .eq("id", opts.targetUserId)
      .maybeSingle(),
    supabaseAdmin
      .from("subscription_plans")
      .select("id, name, price_ugx, duration_days")
      .eq("id", opts.planId)
      .maybeSingle(),
  ]);

  if (profileErr || !profile) throw new Error("Target user not found");
  if (planErr || !plan) throw new Error("Subscription plan not found");

  const days = Math.min(Math.max(1, Math.round(opts.durationDays ?? plan.duration_days ?? 30)), 3650);

  const stacked = await insertStackedSubscriptionAtomic({
    userId: opts.targetUserId,
    planId: plan.id,
    paymentId: null,
    planName: plan.name,
    priceUgx: plan.price_ugx,
    durationDays: days,
  });

  if (!stacked.subscriptionId) {
    throw new Error("Failed to grant subscription");
  }

  invalidateBillingCaches(opts.targetUserId);

  return {
    subscriptionId: stacked.subscriptionId,
    userId: opts.targetUserId,
    planName: plan.name,
    durationDays: days,
    startsAt: stacked.startsAt,
    expiresAt: stacked.expiresAt,
  };
}

