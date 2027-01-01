// Server-only subscription verification & free-preview tracking.
// Cancelled subscriptions keep access until expires_at.
import { FREE_PREVIEW_SECONDS, nextPreviewUsage } from "./subscription-rules";

type Admin = (typeof import("@/integrations/supabase/client.server"))["supabaseAdmin"];

/**
 * Account-wide cumulative free-preview key stored in `public.free_previews`.
 * Using a single key per account prevents non-subscribers from resetting their
 * 2-minute (120s) allowance by switching movies, episodes, or reloading.
 */
export const GLOBAL_FREE_PREVIEW_KEY = "global:free_preview";

export type PreviewBeatAction = "start" | "tick" | "pause";

export type SubscriptionVerification = {
  hasUnlimitedAccess: boolean;
  reason: "admin" | "active" | "promotional" | "expired" | "promo-expired" | "unconfirmed-payment" | "none";
  accessType?: "admin" | "paid" | "promotional" | "none";
  subscriptionId: string | null;
  planName: string | null;
  promoCode?: string | null;
  expiresAt: string | null;
  paymentConfirmed: boolean;
};

type SubscriptionRow = {
  id: string;
  plan_id: string | null;
  plan_name: string;
  payment_id: string | null;
  starts_at: string;
  expires_at: string;
  cancelled_at: string | null;
  subscription_type?: string | null;
  subscription_status?: string | null;
  promo_code_id?: string | null;
  payment_reference?: string | null;
};

type PromoRedemptionAccessRow = {
  id: string;
  promo_code_id: string;
  promo_code_text: string;
  benefit_type: string;
  access_duration_days: number;
  access_start_at: string;
  access_expires_at: string;
  redemption_status: string;
  subscription_id: string | null;
  revoked_at: string | null;
};

function isPromotionalSubscriptionRow(row: SubscriptionRow): boolean {
  return (
    row.subscription_type === "promotional" ||
    Boolean(row.promo_code_id) ||
    Boolean(row.payment_reference && row.payment_reference.startsWith("PROMO:"))
  );
}

/**
 * Authoritative server-side subscription verification.
 *
 * Priority & enforcement rules:
 * 1. Admins always have unlimited access.
 * 2. Active confirmed PAID subscriptions ALWAYS take priority over promotional access.
 *    (Cancelled paid subscriptions remain valid until their original `expires_at`.)
 * 3. If no active paid subscription exists, active non-revoked PROMOTIONAL access
 *    (`starts_at <= now < expires_at`) grants temporary unlimited premium access.
 * 4. Expired promotional access is automatically marked `"expired"` server-side,
 *    immediately removes premium access, and returns `reason: "promo-expired"`.
 */
type ActiveSubscriptionCacheEntry = {
  result: SubscriptionVerification;
  expiresAtMs: number;
};

const ACTIVE_SUB_CACHE_TTL_MS = 20_000;
const ACTIVE_SUB_CACHE_MAX_ENTRIES = 1_000;
const activeSubscriptionCache = new Map<string, ActiveSubscriptionCacheEntry>();

export function invalidateActiveSubscriptionCache(userId: string): void {
  activeSubscriptionCache.delete(userId);
}

/**
 * Synchronous L1 cache peek for confirmed active/admin subscriptions.
 * Returns null under Vitest or when not cached so callers fall back to full DB verification.
 */
export function peekCachedActiveSubscription(userId: string): SubscriptionVerification | null {
  if (typeof process !== "undefined" && Boolean(process.env["VITEST"])) {
    return null;
  }
  const cached = activeSubscriptionCache.get(userId);
  if (!cached) return null;
  if (Date.now() < cached.expiresAtMs) {
    return cached.result;
  }
  activeSubscriptionCache.delete(userId);
  return null;
}

function cacheUnlimitedSubscription(userId: string, result: SubscriptionVerification, nowMs: number): void {
  if (!result.hasUnlimitedAccess) return;
  let ttlMs = ACTIVE_SUB_CACHE_TTL_MS;
  if (result.expiresAt) {
    const subExpMs = new Date(result.expiresAt).getTime();
    if (!Number.isFinite(subExpMs) || subExpMs <= nowMs + 15_000) return;
    ttlMs = Math.min(ttlMs, subExpMs - nowMs - 10_000);
  }
  if (ttlMs < 2_000) return;
  if (activeSubscriptionCache.size >= ACTIVE_SUB_CACHE_MAX_ENTRIES) {
    const oldest = activeSubscriptionCache.keys().next().value;
    if (oldest !== undefined) activeSubscriptionCache.delete(oldest);
  }
  activeSubscriptionCache.set(userId, { result, expiresAtMs: nowMs + ttlMs });
}

export async function verifyActiveSubscription(
  admin: Admin,
  userId: string,
  now?: Date,
): Promise<SubscriptionVerification> {
  const canUseCache =
    now === undefined && !(typeof process !== "undefined" && Boolean(process.env["VITEST"]));
  const effectiveNow = now ?? new Date();
  const nowMs = effectiveNow.getTime();

  if (canUseCache) {
    const cached = activeSubscriptionCache.get(userId);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.result;
    }
    if (cached) activeSubscriptionCache.delete(userId);
  }
  // Query subscriptions with graceful fallback for mocks/older schemas without promo columns
  const fetchSubscriptions = async (): Promise<SubscriptionRow[]> => {
    try {
      const first = await admin
        .from("subscriptions")
        .select(
          "id, plan_id, plan_name, payment_id, starts_at, expires_at, cancelled_at, subscription_type, subscription_status, promo_code_id, payment_reference",
        )
        .eq("user_id", userId)
        .order("expires_at", { ascending: false })
        .limit(20);
      if (!first.error) {
        return (first.data ?? []) as unknown as SubscriptionRow[];
      }
      const fallback = await admin
        .from("subscriptions")
        .select("id, plan_id, plan_name, payment_id, starts_at, expires_at, cancelled_at")
        .eq("user_id", userId)
        .order("expires_at", { ascending: false })
        .limit(20);
      return (fallback.data ?? []) as SubscriptionRow[];
    } catch {
      return [];
    }
  };

  const fetchPromoRedemptions = async (): Promise<PromoRedemptionAccessRow[]> => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = await (admin as any)
        .from("promo_code_redemptions")
        .select(
          "id, promo_code_id, promo_code_text, benefit_type, access_duration_days, access_start_at, access_expires_at, redemption_status, subscription_id, revoked_at",
        )
        .eq("user_id", userId)
        .order("access_expires_at", { ascending: false })
        .limit(20);
      if (res?.error) return [];
      return (res?.data ?? []) as PromoRedemptionAccessRow[];
    } catch {
      return [];
    }
  };

  const [{ data: isAdmin }, rows, promoRedemptions] = await Promise.all([
    admin.rpc("has_role", { _user_id: userId, _role: "admin" }),
    fetchSubscriptions(),
    fetchPromoRedemptions(),
  ]);

  if (isAdmin) {
    const adminResult: SubscriptionVerification = {
      hasUnlimitedAccess: true,
      reason: "admin",
      accessType: "admin",
      subscriptionId: null,
      planName: null,
      promoCode: null,
      expiresAt: null,
      paymentConfirmed: true,
    };
    if (canUseCache) cacheUnlimitedSubscription(userId, adminResult, nowMs);
    return adminResult;
  }

  // Auto-mark any expired promotional records as `"expired"` asynchronously without blocking verification
  const staleRedemptions = promoRedemptions.filter(
    (r) =>
      r.redemption_status === "active" &&
      !r.revoked_at &&
      Number.isFinite(new Date(r.access_expires_at).getTime()) &&
      new Date(r.access_expires_at).getTime() <= nowMs,
  );
  if (staleRedemptions.length > 0) {
    void Promise.all(
      staleRedemptions.map(async (r) => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (admin as any)
            .from("promo_code_redemptions")
            .update({ redemption_status: "expired" })
            .eq("id", r.id)
            .eq("redemption_status", "active");
          if (r.subscription_id) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await (admin as any)
              .from("subscriptions")
              .update({ subscription_status: "expired" })
              .eq("id", r.subscription_id);
          }
        } catch {
          // ignore
        }
      }),
    );
  }

  const paidRows = rows.filter((r) => !isPromotionalSubscriptionRow(r));
  const promoSubRows = rows.filter((r) => isPromotionalSubscriptionRow(r));

  const paidInWindow = paidRows.filter((row) => {
    const expiresMs = new Date(row.expires_at).getTime();
    const startsMs = row.starts_at ? new Date(row.starts_at).getTime() : 0;
    return (
      Number.isFinite(expiresMs) &&
      expiresMs > nowMs &&
      (!Number.isFinite(startsMs) || startsMs <= nowMs)
    );
  });

  // 1. Check active PAID subscriptions first (paid ALWAYS takes priority over promotional)
  let unconfirmedPaidRow: SubscriptionRow | null = null;
  if (paidInWindow.length > 0) {
    const linkedPaymentIds = Array.from(
      new Set(paidInWindow.map((sub) => sub.payment_id).filter((id): id is string => Boolean(id))),
    );
    const confirmedPaymentIds = new Set<string>();
    if (linkedPaymentIds.length > 0) {
      const { data: payments } = await admin
        .from("payments")
        .select("id, status")
        .in("id", linkedPaymentIds);
      for (const p of payments ?? []) {
        if (p.status === "successful" || p.status === "completed") {
          confirmedPaymentIds.add(p.id);
        }
      }
    }

    const validPaid = paidInWindow.find(
      (sub) => !sub.payment_id || confirmedPaymentIds.has(sub.payment_id),
    );
    if (validPaid) {
      const paidResult: SubscriptionVerification = {
        hasUnlimitedAccess: true,
        reason: "active",
        accessType: "paid",
        subscriptionId: validPaid.id,
        planName: validPaid.plan_name,
        promoCode: null,
        expiresAt: validPaid.expires_at,
        paymentConfirmed: true,
      };
      if (canUseCache) cacheUnlimitedSubscription(userId, paidResult, nowMs);
      return paidResult;
    }
    unconfirmedPaidRow = paidInWindow[0] ?? null;
  }

  // 2. Check active non-revoked PROMOTIONAL access (from promo_code_redemptions OR promotional subscriptions)
  const activePromoRedemption = promoRedemptions.find((r) => {
    if (
      r.revoked_at ||
      r.redemption_status === "revoked" ||
      r.redemption_status === "expired" ||
      r.redemption_status === "applied"
    ) {
      return false;
    }
    const grantsPremium = r.benefit_type === "free_premium";
    if (!grantsPremium) return false;
    const startMs = new Date(r.access_start_at).getTime();
    const expMs = new Date(r.access_expires_at).getTime();
    return Number.isFinite(expMs) && expMs > nowMs && (!Number.isFinite(startMs) || startMs <= nowMs);
  });

  if (activePromoRedemption) {
    const promoResult: SubscriptionVerification = {
      hasUnlimitedAccess: true,
      reason: "promotional",
      accessType: "promotional",
      subscriptionId: activePromoRedemption.subscription_id ?? activePromoRedemption.id,
      planName: `Promotional Access (${activePromoRedemption.promo_code_text})`,
      promoCode: activePromoRedemption.promo_code_text,
      expiresAt: activePromoRedemption.access_expires_at,
      paymentConfirmed: false,
    };
    if (canUseCache) cacheUnlimitedSubscription(userId, promoResult, nowMs);
    return promoResult;
  }

  const activePromoSub = promoSubRows.find((row) => {
    if (row.subscription_status === "revoked" || row.subscription_status === "expired") {
      return false;
    }
    const expiresMs = new Date(row.expires_at).getTime();
    const startsMs = row.starts_at ? new Date(row.starts_at).getTime() : 0;
    return (
      Number.isFinite(expiresMs) &&
      expiresMs > nowMs &&
      (!Number.isFinite(startsMs) || startsMs <= nowMs)
    );
  });

  if (activePromoSub) {
    const codeFromRef = activePromoSub.payment_reference?.startsWith("PROMO:")
      ? activePromoSub.payment_reference.slice(6)
      : null;
    const promoSubResult: SubscriptionVerification = {
      hasUnlimitedAccess: true,
      reason: "promotional",
      accessType: "promotional",
      subscriptionId: activePromoSub.id,
      planName: activePromoSub.plan_name || "Promotional Access",
      promoCode: codeFromRef,
      expiresAt: activePromoSub.expires_at,
      paymentConfirmed: false,
    };
    if (canUseCache) cacheUnlimitedSubscription(userId, promoSubResult, nowMs);
    return promoSubResult;
  }

  // 3. Unconfirmed payment pending
  if (unconfirmedPaidRow) {
    return {
      hasUnlimitedAccess: false,
      reason: "unconfirmed-payment",
      accessType: "none",
      subscriptionId: unconfirmedPaidRow.id,
      planName: unconfirmedPaidRow.plan_name,
      promoCode: null,
      expiresAt: unconfirmedPaidRow.expires_at,
      paymentConfirmed: false,
    };
  }

  // 4. Determine whether expired promotional access or expired paid subscription applies
  const expiredPromoRedemption = promoRedemptions.find(
    (r) =>
      r.benefit_type === "free_premium" &&
      r.redemption_status !== "applied" &&
      (r.revoked_at ||
        r.redemption_status === "revoked" ||
        r.redemption_status === "expired" ||
        new Date(r.access_expires_at).getTime() <= nowMs),
  );
  const latestPaid = paidRows[0] ?? null;
  const latestPromoSub = promoSubRows[0] ?? null;

  const promoExpiryMs = expiredPromoRedemption
    ? new Date(expiredPromoRedemption.access_expires_at).getTime()
    : latestPromoSub
      ? new Date(latestPromoSub.expires_at).getTime()
      : -1;
  const paidExpiryMs = latestPaid ? new Date(latestPaid.expires_at).getTime() : -1;

  if (promoExpiryMs > 0 && promoExpiryMs >= paidExpiryMs) {
    return {
      hasUnlimitedAccess: false,
      reason: "promo-expired",
      accessType: "none",
      subscriptionId: expiredPromoRedemption?.subscription_id ?? latestPromoSub?.id ?? null,
      planName: expiredPromoRedemption
        ? `Promotional Access (${expiredPromoRedemption.promo_code_text})`
        : latestPromoSub?.plan_name ?? "Promotional Access",
      promoCode: expiredPromoRedemption?.promo_code_text ?? null,
      expiresAt: expiredPromoRedemption?.access_expires_at ?? latestPromoSub?.expires_at ?? null,
      paymentConfirmed: false,
    };
  }

  if (latestPaid) {
    return {
      hasUnlimitedAccess: false,
      reason: "expired",
      accessType: "none",
      subscriptionId: latestPaid.id,
      planName: latestPaid.plan_name,
      promoCode: null,
      expiresAt: latestPaid.expires_at,
      paymentConfirmed: false,
    };
  }

  return {
    hasUnlimitedAccess: false,
    reason: "none",
    accessType: "none",
    subscriptionId: null,
    planName: null,
    promoCode: null,
    expiresAt: null,
    paymentConfirmed: false,
  };
}

export async function hasPremiumAccess(admin: Admin, userId: string, now = new Date()): Promise<boolean> {
  const result = await verifyActiveSubscription(admin, userId, now);
  return result.hasUnlimitedAccess;
}

type PreviewGateCacheEntry = {
  unlimited: boolean;
  remaining: number;
  expiresAt: number;
};

const PREVIEW_GATE_MAX_ENTRIES = 500;
const PREVIEW_GATE_SAFE_MARGIN_SECONDS = 10;
const previewGateCache = new Map<string, PreviewGateCacheEntry>();

export function invalidatePreviewGateCache(userId: string): void {
  previewGateCache.delete(userId);
  activeSubscriptionCache.delete(userId);
}

export function clearPreviewGateCache(): void {
  previewGateCache.clear();
  activeSubscriptionCache.clear();
}

/**
 * Primes the short-lived (<=3s) startup burst cache right after `getStream` verifies
 * free-preview eligibility so the browser's immediate Range request to `/api/munowatch/play`
 * does not repeat 4 identical Supabase queries milliseconds later.
 * Never primes when remaining <= PREVIEW_GATE_SAFE_MARGIN_SECONDS (10s) or under Vitest.
 */
export function primePreviewGateCache(
  userId: string,
  remaining: number,
  unlimited = false,
): void {
  if (typeof process !== "undefined" && Boolean(process.env["VITEST"])) return;
  if (!unlimited && remaining <= PREVIEW_GATE_SAFE_MARGIN_SECONDS) return;
  const nowMs = Date.now();
  const ttlMs = unlimited
    ? 5_000
    : Math.min(3_000, (remaining - PREVIEW_GATE_SAFE_MARGIN_SECONDS) * 1_000);
  if (ttlMs < 500) return;
  if (previewGateCache.size >= PREVIEW_GATE_MAX_ENTRIES) {
    const oldestKey = previewGateCache.keys().next().value;
    if (oldestKey !== undefined) previewGateCache.delete(oldestKey);
  }
  previewGateCache.set(userId, {
    unlimited,
    remaining,
    expiresAt: nowMs + ttlMs,
  });
}

/**
 * Fast server-enforced playback gate for HTTP Range video requests (`/api/yocinema/play`).
 *
 * Browsers issue 2–4 rapid Range requests during MP4 startup (header, moov atom at EOF, first keyframe).
 * This coalesces those startup bursts for at most 3 seconds ONLY when the user has > 10s of preview
 * remaining (or active premium access). Whenever remaining <= 10s or denied, it ALWAYS checks the
 * database directly so the 2-minute cutoff is never bypassed.
 */
export async function checkFreePreviewPlaybackAllowed(
  admin: Admin,
  userId: string,
  now?: Date,
): Promise<{ allowed: boolean; unlimited: boolean; remaining: number }> {
  const useBurstCache = now === undefined;
  const nowMs = useBurstCache ? Date.now() : now.getTime();

  if (useBurstCache) {
    const cached = previewGateCache.get(userId);
    if (cached && nowMs < cached.expiresAt) {
      return { allowed: true, unlimited: cached.unlimited, remaining: cached.remaining };
    }
    if (cached) {
      previewGateCache.delete(userId);
    }
  }

  const effectiveNow = now ?? new Date(nowMs);
  const access = await verifyActiveSubscription(admin, userId, effectiveNow);
  const unlimited = access.hasUnlimitedAccess;
  let remaining = unlimited ? FREE_PREVIEW_SECONDS : await getRemainingPreviewSeconds(admin, userId, effectiveNow);

  // Server-side enforcement: when a non-subscriber keeps requesting playback chunks
  // without sending client heartbeats, charge elapsed time (capped) on the server.
  if (!unlimited && remaining > 0 && access.reason !== "promo-expired") {
    const { data: previewRow } = await admin
      .from("free_previews")
      .select("seconds_used, last_beat_at")
      .eq("user_id", userId)
      .eq("content_key", GLOBAL_FREE_PREVIEW_KEY)
      .maybeSingle();
    const lastBeat = previewRow?.last_beat_at ? new Date(previewRow.last_beat_at) : null;
    const elapsedMs = lastBeat ? effectiveNow.getTime() - lastBeat.getTime() : Infinity;
    if (!lastBeat || elapsedMs >= 5_000) {
      const used = nextPreviewUsage(previewRow?.seconds_used ?? 0, lastBeat, effectiveNow);
      const exhausted = used >= FREE_PREVIEW_SECONDS;
      await admin.from("free_previews").upsert(
        {
          user_id: userId,
          content_key: GLOBAL_FREE_PREVIEW_KEY,
          seconds_used: used,
          last_beat_at: exhausted ? null : effectiveNow.toISOString(),
        },
        { onConflict: "user_id,content_key" },
      );
      remaining = Math.max(0, FREE_PREVIEW_SECONDS - used);
    }
  }

  const allowed = unlimited || (remaining > 0 && access.reason !== "promo-expired");

  if (useBurstCache && allowed && (unlimited || remaining > PREVIEW_GATE_SAFE_MARGIN_SECONDS)) {
    const ttlMs = unlimited
      ? 5_000
      : Math.min(3_000, (remaining - PREVIEW_GATE_SAFE_MARGIN_SECONDS) * 1_000);
    if (ttlMs >= 500) {
      if (previewGateCache.size >= PREVIEW_GATE_MAX_ENTRIES) {
        const oldestKey = previewGateCache.keys().next().value;
        if (oldestKey !== undefined) previewGateCache.delete(oldestKey);
      }
      previewGateCache.set(userId, {
        unlimited,
        remaining,
        expiresAt: nowMs + ttlMs,
      });
    }
  }

  return { allowed, unlimited, remaining };
}

/**
 * Returns the remaining free-preview seconds (0..FREE_PREVIEW_SECONDS) for an account
 * using server-side database state. If an active playback session was interrupted (e.g.
 * browser refresh without pausing), elapsed wall time since `last_beat_at` is accounted for.
 */
export async function getRemainingPreviewSeconds(
  admin: Admin,
  userId: string,
  now = new Date(),
): Promise<number> {
  const { data: row } = await admin
    .from("free_previews")
    .select("seconds_used, last_beat_at")
    .eq("user_id", userId)
    .eq("content_key", GLOBAL_FREE_PREVIEW_KEY)
    .maybeSingle();

  if (!row) return FREE_PREVIEW_SECONDS;

  const lastBeat = row.last_beat_at ? new Date(row.last_beat_at) : null;
  const effectiveUsed = lastBeat
    ? nextPreviewUsage(row.seconds_used ?? 0, lastBeat, now)
    : Math.min(FREE_PREVIEW_SECONDS, row.seconds_used ?? 0);

  return Math.max(0, FREE_PREVIEW_SECONDS - effectiveUsed);
}

/**
 * Records a server-authoritative free-preview playback heartbeat for the user.
 *
 * - `"start"`: Marks playback as active; if a previous session was still open (`last_beat_at != null`),
 *   counts elapsed seconds first so rapid refreshes or switching titles cannot reset the timer.
 * - `"tick"`: Counts real server-clock elapsed seconds since `last_beat_at` and refreshes `last_beat_at`.
 * - `"pause"`: Flushes elapsed seconds and clears `last_beat_at` so pausing does not consume time.
 */
export async function recordPreviewBeat(
  admin: Admin,
  userId: string,
  action: PreviewBeatAction = "tick",
  now = new Date(),
): Promise<{ remaining: number | null; unlimited: boolean }> {
  const access = await verifyActiveSubscription(admin, userId, now);
  if (access.hasUnlimitedAccess) {
    return { remaining: null, unlimited: true };
  }

  const { data: row } = await admin
    .from("free_previews")
    .select("seconds_used, last_beat_at")
    .eq("user_id", userId)
    .eq("content_key", GLOBAL_FREE_PREVIEW_KEY)
    .maybeSingle();

  const lastBeat = row?.last_beat_at ? new Date(row.last_beat_at) : null;
  const used = nextPreviewUsage(row?.seconds_used ?? 0, lastBeat, now);
  const exhausted = used >= FREE_PREVIEW_SECONDS;
  const nextLastBeatAt = action === "pause" || exhausted ? null : now.toISOString();

  await admin.from("free_previews").upsert(
    {
      user_id: userId,
      content_key: GLOBAL_FREE_PREVIEW_KEY,
      seconds_used: used,
      last_beat_at: nextLastBeatAt,
    },
    { onConflict: "user_id,content_key" },
  );

  const remaining = Math.max(0, FREE_PREVIEW_SECONDS - used);
  if (action === "pause" || remaining <= PREVIEW_GATE_SAFE_MARGIN_SECONDS) {
    invalidatePreviewGateCache(userId);
  }

  return {
    remaining,
    unlimited: false,
  };
}

/**
 * Records that a free-preview stream or signed playback ticket was issued by the server.
 * Charges elapsed wall time (capped at MAX_BEAT_SECONDS per interval) since the previous
 * active timestamp and starts/advances `last_beat_at`, so clients that omit heartbeats
 * still consume their preview allowance on subsequent link, ticket, or heartbeat requests.
 */
export async function recordPreviewStreamIssued(
  admin: Admin,
  userId: string,
  now = new Date(),
): Promise<number> {
  const { data: row } = await admin
    .from("free_previews")
    .select("seconds_used, last_beat_at")
    .eq("user_id", userId)
    .eq("content_key", GLOBAL_FREE_PREVIEW_KEY)
    .maybeSingle();

  const lastBeat = row?.last_beat_at ? new Date(row.last_beat_at) : null;
  const used = nextPreviewUsage(row?.seconds_used ?? 0, lastBeat, now);
  const exhausted = used >= FREE_PREVIEW_SECONDS;
  const nextLastBeatAt = exhausted ? null : now.toISOString();

  await admin.from("free_previews").upsert(
    {
      user_id: userId,
      content_key: GLOBAL_FREE_PREVIEW_KEY,
      seconds_used: used,
      last_beat_at: nextLastBeatAt,
    },
    { onConflict: "user_id,content_key" },
  );

  const remaining = Math.max(0, FREE_PREVIEW_SECONDS - used);
  if (remaining <= PREVIEW_GATE_SAFE_MARGIN_SECONDS) {
    invalidatePreviewGateCache(userId);
  }
  return remaining;
}

export const contentKey = (d: { movieId: string } | { episodeId: string }) =>
  "movieId" in d ? `movie:${d.movieId}` : `episode:${d.episodeId}`;
