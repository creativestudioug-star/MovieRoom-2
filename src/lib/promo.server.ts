// Server-only Promo Code, Promotional Trial, Subscription Integration & Admin Analytics engine.
// SECURITY: Never import this file in client/browser code.

import { executeDatabaseSql, getDatabaseUrl } from "./db.server";
import { invalidatePreviewGateCache, verifyActiveSubscription } from "./access.server";
import {
  computePromoAnalytics,
  computePromotionalWindow,
  DEFAULT_PROMO_CODE,
  evaluatePromoRedemption,
  formatPromoSuccessMessage,
  isValidPromoCodeFormat,
  normalizePromoCode,
  PROMO_MESSAGES,
  resolveEffectiveRedemptionStatus,
  type AccountSubscriptionState,
  type PromoAnalyticsSummary,
  type PromoAttemptOutcome,
  type PromoAttemptRecord,
  type PromoBenefitType,
  type PromoCodeRecord,
  type PromoOnboardingStatus,
  type PromoRedemptionRecord,
} from "./promo-rules";

export const REQUIRED_PROMO_TABLES = [
  "promo_codes",
  "promo_code_redemptions",
  "promo_redemption_attempts",
  "user_promo_onboarding",
] as const;

export const PROMO_SETUP_SQL = `-- MovieStream Promo Codes, Free Trials & Subscription Management — Idempotent PostgreSQL Setup SQL
-- Safe to run multiple times in Supabase SQL Editor or via automatic DATABASE_URL sync.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.promo_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  benefit_type text NOT NULL DEFAULT 'free_premium' CHECK (benefit_type IN ('free_premium', 'subscription_discount', 'custom_reward')),
  access_duration_days integer NOT NULL DEFAULT 7 CHECK (access_duration_days >= 0),
  discount_percentage integer NULL CHECK (discount_percentage IS NULL OR (discount_percentage >= 1 AND discount_percentage <= 100)),
  custom_reward_label text NULL,
  start_date timestamptz NULL,
  expiration_date timestamptz NULL,
  max_redemptions integer NULL CHECK (max_redemptions IS NULL OR max_redemptions >= 1),
  redemption_count integer NOT NULL DEFAULT 0 CHECK (redemption_count >= 0),
  new_users_only boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT true,
  deleted_at timestamptz NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS benefit_type text NOT NULL DEFAULT 'free_premium';
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS access_duration_days integer NOT NULL DEFAULT 7;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS discount_percentage integer NULL;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS custom_reward_label text NULL;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS start_date timestamptz NULL;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS expiration_date timestamptz NULL;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS max_redemptions integer NULL;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS redemption_count integer NOT NULL DEFAULT 0;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS new_users_only boolean NOT NULL DEFAULT true;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS deleted_at timestamptz NULL;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS created_by uuid NULL;
ALTER TABLE public.promo_codes ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_promo_codes_active ON public.promo_codes (is_active, deleted_at);
CREATE INDEX IF NOT EXISTS idx_promo_codes_code_upper ON public.promo_codes (upper(code));

-- Seed default promo code WIRELESS (7 days premium access for new users, unlimited redemptions, manual entry only)
INSERT INTO public.promo_codes (
  code,
  description,
  benefit_type,
  access_duration_days,
  discount_percentage,
  custom_reward_label,
  start_date,
  expiration_date,
  max_redemptions,
  redemption_count,
  new_users_only,
  is_active
)
VALUES (
  'WIRELESS',
  '7 days of complimentary MovieStream Premium access for new users',
  'free_premium',
  7,
  NULL,
  NULL,
  NULL,
  NULL,
  NULL,
  0,
  true,
  true
)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.promo_code_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  promo_code_id uuid NOT NULL REFERENCES public.promo_codes(id) ON DELETE RESTRICT,
  promo_code_text text NOT NULL,
  user_id uuid NOT NULL,
  user_email text NOT NULL DEFAULT '',
  user_name text NOT NULL DEFAULT '',
  benefit_type text NOT NULL DEFAULT 'free_premium',
  access_duration_days integer NOT NULL DEFAULT 0,
  discount_percentage integer NULL,
  custom_reward_label text NULL,
  redeemed_at timestamptz NOT NULL DEFAULT now(),
  access_start_at timestamptz NOT NULL DEFAULT now(),
  access_expires_at timestamptz NOT NULL,
  redemption_status text NOT NULL DEFAULT 'active' CHECK (redemption_status IN ('active', 'reserved', 'expired', 'revoked', 'applied')),
  reserved_payment_id uuid NULL,
  subscription_id uuid NULL,
  revoked_at timestamptz NULL,
  revoked_by uuid NULL,
  notes text NULL,
  CONSTRAINT promo_code_redemptions_code_user_uq UNIQUE (promo_code_id, user_id)
);

ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS promo_code_text text NOT NULL DEFAULT '';
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS user_email text NOT NULL DEFAULT '';
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS user_name text NOT NULL DEFAULT '';
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS benefit_type text NOT NULL DEFAULT 'free_premium';
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS access_duration_days integer NOT NULL DEFAULT 0;
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS discount_percentage integer NULL;
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS custom_reward_label text NULL;
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS subscription_id uuid NULL;
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS revoked_at timestamptz NULL;
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS revoked_by uuid NULL;
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS notes text NULL;
ALTER TABLE public.promo_code_redemptions ADD COLUMN IF NOT EXISTS reserved_payment_id uuid NULL;

CREATE INDEX IF NOT EXISTS idx_promo_redemptions_user ON public.promo_code_redemptions (user_id, redeemed_at DESC);
CREATE INDEX IF NOT EXISTS idx_promo_redemptions_code ON public.promo_code_redemptions (promo_code_id, redeemed_at DESC);
CREATE INDEX IF NOT EXISTS idx_promo_redemptions_status ON public.promo_code_redemptions (redemption_status, access_expires_at DESC);

CREATE TABLE IF NOT EXISTS public.promo_redemption_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  promo_code_id uuid NULL,
  attempted_code text NOT NULL,
  outcome text NOT NULL,
  error_message text NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_promo_attempts_user_time ON public.promo_redemption_attempts (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_promo_attempts_outcome ON public.promo_redemption_attempts (outcome, created_at DESC);

CREATE TABLE IF NOT EXISTS public.user_promo_onboarding (
  user_id uuid PRIMARY KEY,
  prompt_status text NOT NULL DEFAULT 'pending' CHECK (prompt_status IN ('pending', 'skipped', 'redeemed')),
  dismissed_at timestamptz NULL,
  redeemed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Extend existing public.subscriptions table cleanly (no duplicate subscription tables)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
  ) THEN
    ALTER TABLE public.subscriptions ALTER COLUMN plan_id DROP NOT NULL;
    ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS subscription_type text NOT NULL DEFAULT 'paid';
    ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS subscription_status text NOT NULL DEFAULT 'active';
    ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS promo_code_id uuid NULL REFERENCES public.promo_codes(id) ON DELETE SET NULL;
    ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS payment_reference text NULL;
    CREATE INDEX IF NOT EXISTS idx_subscriptions_user_type_expires
      ON public.subscriptions (user_id, subscription_type, expires_at DESC);
  END IF;
END $$;

-- Enable Row Level Security (server-side service_role bypasses RLS; prevents browser users from mutating promo/subscription rows)
ALTER TABLE public.promo_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promo_code_redemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promo_redemption_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_promo_onboarding ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT USAGE ON SCHEMA public TO service_role;
    GRANT ALL ON TABLE public.promo_codes TO service_role;
    GRANT ALL ON TABLE public.promo_code_redemptions TO service_role;
    GRANT ALL ON TABLE public.promo_redemption_attempts TO service_role;
    GRANT ALL ON TABLE public.user_promo_onboarding TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';`;

// ---------------------------------------------------------------------------
// Schema readiness & concurrency locks
// ---------------------------------------------------------------------------

const PG_RETRY_COOLDOWN_MS = 30_000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS_PER_WINDOW = 10;

let _schemaVerified = false;
let _tablesAvailable = true;
let _inFlightSchemaCheck: Promise<boolean> | null = null;
let _lastPgFailureAt = 0;
let _lastSyncError: string | null = null;
let _missingTables: string[] = [];

const locks = new Map<string, Promise<unknown>>();

async function withPromoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  locks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === chained) {
      locks.delete(key);
    }
  }
}

function isMissingTableError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const msg = (error.message ?? "").toLowerCase();
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    error.code === "PGRST204" ||
    msg.includes("does not exist") ||
    msg.includes("schema cache") ||
    msg.includes("could not find the table")
  );
}

async function getAdminClient() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return supabaseAdmin as any;
}

async function probePromoTablesViaSupabase(): Promise<{
  ready: boolean;
  missingTables: string[];
  probeError: string | null;
}> {
  try {
    const admin = await getAdminClient();
    const checks = await Promise.all(
      REQUIRED_PROMO_TABLES.map(async (table) => {
        const keyCol = table === "user_promo_onboarding" ? "user_id" : "id";
        try {
          const res = await admin.from(table).select(keyCol).limit(1);
          if (res?.error && isMissingTableError(res.error)) {
            return { table, missing: true, error: res.error.message ?? null };
          }
          return { table, missing: false, error: res?.error?.message ?? null };
        } catch (err) {
          return {
            table,
            missing: true,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    const missing = checks.filter((c) => c.missing).map((c) => c.table);
    const firstErr = checks.find((c) => c.missing && c.error)?.error ?? null;
    return { ready: missing.length === 0, missingTables: missing, probeError: firstErr };
  } catch (err) {
    return {
      ready: false,
      missingTables: [...REQUIRED_PROMO_TABLES],
      probeError: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runPromoSchemaSql(): Promise<{ ok: boolean; error: string | null }> {
  const res = await executeDatabaseSql(PROMO_SETUP_SQL);
  if (!res.ok) {
    _lastPgFailureAt = Date.now();
    _lastSyncError = res.error;
    return { ok: false, error: res.error };
  }
  _lastSyncError = null;
  return { ok: true, error: null };
}

export async function ensurePromoSchema(options?: { force?: boolean }): Promise<boolean> {
  if (_schemaVerified && !options?.force) return true;
  const isWorkersRuntime =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
  if (!isWorkersRuntime && _inFlightSchemaCheck && !options?.force) return _inFlightSchemaCheck;

  const task = (async () => {
    try {
      const probe = await probePromoTablesViaSupabase();
      _missingTables = probe.missingTables;
      if (probe.ready && !options?.force) {
        _schemaVerified = true;
        _tablesAvailable = true;
        _lastSyncError = null;
        await ensureDefaultWirelessCodeSeeded().catch(() => {});
        return true;
      }

      const canTryPg =
        options?.force ||
        Date.now() - _lastPgFailureAt >= PG_RETRY_COOLDOWN_MS ||
        _lastPgFailureAt === 0;

      if (canTryPg && getDatabaseUrl()) {
        const sqlRes = await runPromoSchemaSql();
        if (sqlRes.ok) {
          await new Promise((r) => setTimeout(r, 250));
          const verify = await probePromoTablesViaSupabase();
          _missingTables = verify.missingTables;
          if (verify.ready) {
            _schemaVerified = true;
            _tablesAvailable = true;
            _lastSyncError = null;
            await ensureDefaultWirelessCodeSeeded().catch(() => {});
            return true;
          }
          _lastSyncError =
            verify.probeError ||
            "SQL ran, but Supabase PostgREST schema cache is still refreshing. Retry in a few seconds.";
        }
      } else if (!getDatabaseUrl()) {
        _lastSyncError =
          probe.probeError ||
          "Promo tables are missing and DATABASE_URL is not configured. Run the setup SQL once in Supabase SQL Editor.";
      }

      _tablesAvailable = probe.ready;
      if (probe.ready) {
        _schemaVerified = true;
        await ensureDefaultWirelessCodeSeeded().catch(() => {});
      }
      return probe.ready;
    } finally {
      _inFlightSchemaCheck = null;
    }
  })();

  _inFlightSchemaCheck = task;
  return task;
}

/**
 * Ensures the default WIRELESS promo code exists on first setup without resurrecting it
 * if an administrator intentionally soft-deleted it.
 */
async function ensureDefaultWirelessCodeSeeded(): Promise<void> {
  const admin = await getAdminClient();
  const { data: existing } = await admin
    .from("promo_codes")
    .select("id")
    .eq("code", DEFAULT_PROMO_CODE)
    .maybeSingle();

  if (existing?.id) return;

  await admin.from("promo_codes").insert({
    code: DEFAULT_PROMO_CODE,
    description: "7 days of complimentary MovieStream Premium access for new users",
    benefit_type: "free_premium",
    access_duration_days: 7,
    discount_percentage: null,
    custom_reward_label: null,
    start_date: null,
    expiration_date: null,
    max_redemptions: null,
    redemption_count: 0,
    new_users_only: true,
    is_active: true,
    deleted_at: null,
    created_by: null,
  });
}

export function _resetPromoSchemaCacheForTests(): void {
  _schemaVerified = false;
  _tablesAvailable = true;
  _inFlightSchemaCheck = null;
  _lastPgFailureAt = 0;
  _lastSyncError = null;
  _missingTables = [];
}

// ---------------------------------------------------------------------------
// Automatic expiration sync
// ---------------------------------------------------------------------------

/**
 * Automatically marks any expired promotional redemptions and promotional subscriptions
 * as `"expired"` in the database. Safe to call on any subscription/status check.
 */
export async function expireStalePromotionalAccessServer(
  userId?: string,
  now = new Date(),
): Promise<number> {
  const ready = await ensurePromoSchema();
  if (!ready) return 0;

  const admin = await getAdminClient();
  const nowIso = now.toISOString();
  let expiredCount = 0;

  try {
    let q = admin
      .from("promo_code_redemptions")
      .select("id, subscription_id, user_id, access_expires_at, redemption_status")
      .eq("redemption_status", "active")
      .lte("access_expires_at", nowIso);
    if (userId) q = q.eq("user_id", userId);
    const { data: staleRows } = await q;

    const stale = (staleRows ?? []) as Array<{
      id: string;
      subscription_id: string | null;
      user_id: string;
    }>;

    if (stale.length > 0) {
      const staleIds = stale.map((r) => r.id);
      const staleSubIds = stale
        .map((r) => r.subscription_id)
        .filter((id): id is string => Boolean(id));

      await Promise.all([
        admin
          .from("promo_code_redemptions")
          .update({ redemption_status: "expired" })
          .in("id", staleIds)
          .eq("redemption_status", "active"),
        staleSubIds.length > 0
          ? admin
              .from("subscriptions")
              .update({ subscription_status: "expired" })
              .in("id", staleSubIds)
              .catch(() => {
                // Non-fatal if subscriptions table doesn't yet have subscription_status column
              })
          : Promise.resolve(),
      ]);

      for (const row of stale) {
        invalidatePreviewGateCache(row.user_id);
      }
      expiredCount = stale.length;
    }
  } catch {
    // Non-fatal
  }

  return expiredCount;
}

// ---------------------------------------------------------------------------
// Onboarding popup state (never repeatedly displayed after skip or redeem)
// ---------------------------------------------------------------------------

export async function markPromoOnboardingPendingServer(userId: string): Promise<void> {
  const ready = await ensurePromoSchema();
  if (!ready) return;
  const admin = await getAdminClient();
  const { data: existing } = await admin
    .from("user_promo_onboarding")
    .select("user_id, prompt_status")
    .eq("user_id", userId)
    .maybeSingle();

  if (existing) return;

  await admin.from("user_promo_onboarding").upsert(
    {
      user_id: userId,
      prompt_status: "pending",
      dismissed_at: null,
      redeemed_at: null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
}

export async function dismissPromoPopupServer(userId: string): Promise<{ ok: true }> {
  const ready = await ensurePromoSchema();
  if (!ready) return { ok: true };
  const admin = await getAdminClient();
  const nowIso = new Date().toISOString();

  const { data: existing } = await admin
    .from("user_promo_onboarding")
    .select("prompt_status")
    .eq("user_id", userId)
    .maybeSingle();

  if (existing?.prompt_status === "redeemed") {
    return { ok: true };
  }

  await admin.from("user_promo_onboarding").upsert(
    {
      user_id: userId,
      prompt_status: "skipped",
      dismissed_at: nowIso,
      updated_at: nowIso,
    },
    { onConflict: "user_id" },
  );
  return { ok: true };
}

// ---------------------------------------------------------------------------
// User promotional & subscription status summary
// ---------------------------------------------------------------------------

export type UserPromoSubscriptionSummary = {
  accountState: AccountSubscriptionState;
  hasUnlimitedAccess: boolean;
  isAdmin: boolean;
  /** True only for a newly registered user who has neither skipped nor redeemed yet and has no active subscription. */
  shouldShowWelcomePopup: boolean;
  onboardingStatus: PromoOnboardingStatus | "none";
  paidSubscription: {
    id: string;
    planName: string;
    startsAt: string;
    expiresAt: string;
    cancelledAt: string | null;
    active: boolean;
  } | null;
  promotionalAccess: {
    redemptionId: string;
    promoCode: string;
    benefitType: PromoBenefitType;
    accessDurationDays: number;
    redeemedAt: string;
    startsAt: string;
    expiresAt: string;
    status: "active" | "expired" | "revoked" | "applied";
  } | null;
  activeDiscountPromo: {
    redemptionId: string;
    promoCode: string;
    discountPercentage: number;
    expiresAt: string;
  } | null;
  redemptionHistory: Array<{
    id: string;
    promoCode: string;
    benefitType: PromoBenefitType;
    accessDurationDays: number;
    discountPercentage: number | null;
    customRewardLabel: string | null;
    redeemedAt: string;
    accessExpiresAt: string;
    status: "active" | "expired" | "revoked" | "applied";
  }>;
};

export async function getUserPromoStatusServer(
  userId: string,
  now = new Date(),
): Promise<UserPromoSubscriptionSummary> {
  const ready = await ensurePromoSchema();
  const admin = await getAdminClient();

  if (ready) {
    await expireStalePromotionalAccessServer(userId, now);
  }

  const [verification, subsRes, profileRes, onboardingRes, redemptionsRes] = await Promise.all([
    verifyActiveSubscription(admin, userId, now),
    admin
      .from("subscriptions")
      .select("id, plan_id, plan_name, payment_id, starts_at, expires_at, cancelled_at, subscription_type, subscription_status, promo_code_id")
      .eq("user_id", userId)
      .order("expires_at", { ascending: false })
      .limit(20)
      .then(async (r: { data: unknown; error: { message?: string } | null }) => {
        // Fallback if subscriptions hasn't been altered with new columns yet
        if (r.error) {
          return admin
            .from("subscriptions")
            .select("id, plan_id, plan_name, payment_id, starts_at, expires_at, cancelled_at")
            .eq("user_id", userId)
            .order("expires_at", { ascending: false })
            .limit(20);
        }
        return r;
      }),
    admin.from("profiles").select("created_at").eq("id", userId).maybeSingle(),
    ready
      ? admin.from("user_promo_onboarding").select("*").eq("user_id", userId).maybeSingle()
      : Promise.resolve({ data: null }),
    ready
      ? admin
          .from("promo_code_redemptions")
          .select("*")
          .eq("user_id", userId)
          .order("redeemed_at", { ascending: false })
          .limit(25)
      : Promise.resolve({ data: [] }),
  ]);

  const nowMs = now.getTime();
  const subs = (subsRes?.data ?? []) as Array<{
    id: string;
    plan_name: string;
    payment_id: string | null;
    starts_at: string;
    expires_at: string;
    cancelled_at: string | null;
    subscription_type?: string | null;
    promo_code_id?: string | null;
  }>;

  const paidRows = subs.filter(
    (s) => s.subscription_type !== "promotional" && !s.promo_code_id,
  );
  const latestPaid = paidRows[0] ?? null;
  const activePaid = paidRows.find((s) => {
    const exp = new Date(s.expires_at).getTime();
    const start = s.starts_at ? new Date(s.starts_at).getTime() : 0;
    return Number.isFinite(exp) && exp > nowMs && (!Number.isFinite(start) || start <= nowMs);
  });

  const paidSummary =
    activePaid || latestPaid
      ? {
          id: (activePaid ?? latestPaid)!.id,
          planName: (activePaid ?? latestPaid)!.plan_name || "Premium",
          startsAt: (activePaid ?? latestPaid)!.starts_at,
          expiresAt: (activePaid ?? latestPaid)!.expires_at,
          cancelledAt: (activePaid ?? latestPaid)!.cancelled_at,
          active: Boolean(activePaid) && verification.accessType === "paid",
        }
      : null;

  const redemptions = ((redemptionsRes?.data ?? []) as PromoRedemptionRecord[]).map((r) => ({
    ...r,
    effectiveStatus: resolveEffectiveRedemptionStatus(r, now),
  }));

  const premiumRedemptions = redemptions.filter(
    (r) => r.benefit_type === "free_premium" || r.access_duration_days > 0,
  );
  const activePromo = premiumRedemptions.find((r) => r.effectiveStatus === "active") ?? null;
  const latestPromo = activePromo ?? premiumRedemptions[0] ?? null;

  const promotionalAccess = latestPromo
    ? {
        redemptionId: latestPromo.id,
        promoCode: latestPromo.promo_code_text,
        benefitType: latestPromo.benefit_type,
        accessDurationDays: latestPromo.access_duration_days,
        redeemedAt: latestPromo.redeemed_at,
        startsAt: latestPromo.access_start_at,
        expiresAt: latestPromo.access_expires_at,
        status: latestPromo.effectiveStatus,
      }
    : null;

  const discountPromoRow = redemptions.find(
    (r) =>
      r.benefit_type === "subscription_discount" &&
      r.effectiveStatus === "active" &&
      (r.discount_percentage ?? 0) > 0,
  );
  const activeDiscountPromo = discountPromoRow
    ? {
        redemptionId: discountPromoRow.id,
        promoCode: discountPromoRow.promo_code_text,
        discountPercentage: discountPromoRow.discount_percentage!,
        expiresAt: discountPromoRow.access_expires_at,
      }
    : null;

  // Determine authoritative account status (paid ALWAYS takes priority over promotional)
  let accountState: AccountSubscriptionState = "free";
  if (paidSummary?.active) {
    accountState = "active_paid";
  } else if (promotionalAccess?.status === "active") {
    accountState = "promotional_active";
  } else if (
    promotionalAccess &&
    (promotionalAccess.status === "expired" || promotionalAccess.status === "revoked") &&
    (!paidSummary ||
      new Date(promotionalAccess.expiresAt).getTime() >= new Date(paidSummary.expiresAt).getTime())
  ) {
    accountState = "promo_expired";
  } else if (paidSummary && !paidSummary.active) {
    accountState = "paid_expired";
  }

  const onboardingRow = onboardingRes?.data as { prompt_status?: PromoOnboardingStatus } | null;
  const onboardingStatus: PromoOnboardingStatus | "none" = onboardingRow?.prompt_status ?? "none";

  // Show welcome popup ONLY for newly registered users who have NOT skipped or redeemed yet,
  // and have NO active subscription or prior redemptions.
  const createdAtIso = (profileRes?.data as { created_at?: string } | null)?.created_at ?? null;
  const createdRecently =
    createdAtIso !== null &&
    Number.isFinite(new Date(createdAtIso).getTime()) &&
    nowMs - new Date(createdAtIso).getTime() <= 24 * 60 * 60 * 1000;

  const shouldShowWelcomePopup =
    ready &&
    !verification.hasUnlimitedAccess &&
    redemptions.length === 0 &&
    subs.length === 0 &&
    onboardingStatus !== "skipped" &&
    onboardingStatus !== "redeemed" &&
    (onboardingStatus === "pending" || createdRecently);

  return {
    accountState,
    hasUnlimitedAccess: verification.hasUnlimitedAccess,
    isAdmin: verification.reason === "admin",
    shouldShowWelcomePopup,
    onboardingStatus,
    paidSubscription: paidSummary,
    promotionalAccess,
    activeDiscountPromo,
    redemptionHistory: redemptions.map((r) => ({
      id: r.id,
      promoCode: r.promo_code_text,
      benefitType: r.benefit_type,
      accessDurationDays: r.access_duration_days,
      discountPercentage: r.discount_percentage,
      customRewardLabel: r.custom_reward_label,
      redeemedAt: r.redeemed_at,
      accessExpiresAt: r.access_expires_at,
      status: r.effectiveStatus,
    })),
  };
}

// ---------------------------------------------------------------------------
// Manual Promo Code Redemption (Transactional, Race-Safe, Rate-Limited)
// ---------------------------------------------------------------------------

export type RedeemPromoCodeResult = {
  ok: boolean;
  message: string;
  outcome: PromoAttemptOutcome;
  redemption?: {
    id: string;
    promoCode: string;
    benefitType: PromoBenefitType;
    accessDurationDays: number;
    discountPercentage: number | null;
    customRewardLabel: string | null;
    redeemedAt: string;
    accessStartAt: string;
    accessExpiresAt: string;
  };
};

async function recordAttempt(params: {
  userId: string;
  promoCodeId: string | null;
  attemptedCode: string;
  outcome: PromoAttemptOutcome;
  errorMessage: string | null;
  now: Date;
}): Promise<void> {
  try {
    const admin = await getAdminClient();
    await admin.from("promo_redemption_attempts").insert({
      user_id: params.userId,
      promo_code_id: params.promoCodeId,
      attempted_code: params.attemptedCode || "(EMPTY)",
      outcome: params.outcome,
      error_message: params.errorMessage,
      created_at: params.now.toISOString(),
    });
  } catch {
    // Logging failure never blocks user flow
  }
}

export async function redeemPromoCodeServer(params: {
  userId: string;
  rawCode: string;
  userEmail?: string | null;
  now?: Date;
}): Promise<RedeemPromoCodeResult> {
  const now = params.now ?? new Date();
  const normalizedCode = normalizePromoCode(params.rawCode);

  if (!normalizedCode) {
    return {
      ok: false,
      outcome: "invalid",
      message: PROMO_MESSAGES.INVALID,
    };
  }

  const ready = await ensurePromoSchema();
  if (!ready) {
    return {
      ok: false,
      outcome: "invalid",
      message:
        "Promo code system tables are not initialized yet. Ask an administrator to run Promo SQL sync in Admin → Promo Codes.",
    };
  }

  // Acquire per-user and per-code locks in canonical order to avoid race conditions
  const lockKeys = Array.from(
    new Set([`user:${params.userId}`, `code:${normalizedCode}`]),
  ).sort();

  const runWithLocks = async (): Promise<RedeemPromoCodeResult> => {
    const admin = await getAdminClient();

    // 1. Rate-limit repeated failed redemption attempts per user
    const windowStartIso = new Date(now.getTime() - RATE_LIMIT_WINDOW_MS).toISOString();
    const { data: recentAttempts } = await admin
      .from("promo_redemption_attempts")
      .select("id, outcome")
      .eq("user_id", params.userId)
      .gte("created_at", windowStartIso)
      .limit(50);

    const recentFailures = (
      (recentAttempts ?? []) as Array<{ outcome: string }>
    ).filter((a) => a.outcome !== "success").length;

    if (recentFailures >= MAX_FAILED_ATTEMPTS_PER_WINDOW) {
      await recordAttempt({
        userId: params.userId,
        promoCodeId: null,
        attemptedCode: normalizedCode,
        outcome: "rate_limited",
        errorMessage: PROMO_MESSAGES.RATE_LIMITED,
        now,
      });
      return {
        ok: false,
        outcome: "rate_limited",
        message: PROMO_MESSAGES.RATE_LIMITED,
      };
    }

    // 2. Load promo code + user profile + prior paid subscriptions
    const [{ data: promoRow }, { data: profile }, { data: paidPayments }, { data: userSubs }] =
      await Promise.all([
        admin.from("promo_codes").select("*").eq("code", normalizedCode).maybeSingle(),
        admin
          .from("profiles")
          .select("full_name, email, created_at")
          .eq("id", params.userId)
          .maybeSingle(),
        admin
          .from("payments")
          .select("id")
          .eq("user_id", params.userId)
          .eq("status", "successful")
          .limit(1),
        admin
          .from("subscriptions")
          .select("id, payment_id, subscription_type, promo_code_id")
          .eq("user_id", params.userId)
          .limit(20)
          .then(async (r: { data: unknown; error: { message?: string } | null }) => {
            if (r.error) {
              return admin
                .from("subscriptions")
                .select("id, payment_id")
                .eq("user_id", params.userId)
                .limit(20);
            }
            return r;
          }),
      ]);

    const promo = (promoRow ?? null) as PromoCodeRecord | null;

    let alreadyRedeemedByUser = false;
    if (promo?.id) {
      const { data: existingRedemption } = await admin
        .from("promo_code_redemptions")
        .select("id")
        .eq("promo_code_id", promo.id)
        .eq("user_id", params.userId)
        .maybeSingle();
      alreadyRedeemedByUser = Boolean(existingRedemption?.id);
    }

    const paidSubs = (
      (userSubs?.data ?? []) as Array<{
        payment_id?: string | null;
        subscription_type?: string | null;
        promo_code_id?: string | null;
      }>
    ).filter((s) => Boolean(s.payment_id) || (s.subscription_type !== "promotional" && !s.promo_code_id));

    const hasPriorPaidSubscription =
      ((paidPayments ?? []) as unknown[]).length > 0 || paidSubs.length > 0;

    const validation = evaluatePromoRedemption(promo, {
      now,
      alreadyRedeemedByUser,
      hasPriorPaidSubscription,
      userCreatedAt: (profile as { created_at?: string } | null)?.created_at ?? null,
    });

    if (!validation.ok) {
      await recordAttempt({
        userId: params.userId,
        promoCodeId: promo?.id ?? null,
        attemptedCode: normalizedCode,
        outcome: validation.outcome,
        errorMessage: validation.message,
        now,
      });
      return {
        ok: false,
        outcome: validation.outcome,
        message: validation.message,
      };
    }

    const validPromo = promo!;

    // 3. Atomically claim a redemption_count slot in the database enforcing max_redemptions
    let claimedViaRpc = false;
    let claimedSlot = false;

    const releaseClaimedSlot = async () => {
      if (!claimedSlot) return;
      claimedSlot = false;
      if (claimedViaRpc) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (admin as any).rpc("decrement_promo_redemption_count", {
            p_promo_code_id: validPromo.id,
            p_now: new Date().toISOString(),
          });
        } catch {
          // Best-effort rollback
        }
        return;
      }
      const { data: latestRow } = await admin
        .from("promo_codes")
        .select("redemption_count")
        .eq("id", validPromo.id)
        .maybeSingle();
      if (latestRow && typeof latestRow.redemption_count === "number" && latestRow.redemption_count > 0) {
        await admin
          .from("promo_codes")
          .update({
            redemption_count: latestRow.redemption_count - 1,
            updated_at: new Date().toISOString(),
          })
          .eq("id", validPromo.id)
          .eq("redemption_count", latestRow.redemption_count);
      }
    };

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: rpcCount, error: rpcErr } = await (admin as any).rpc(
        "increment_promo_redemption_count",
        {
          p_promo_code_id: validPromo.id,
          p_now: now.toISOString(),
        },
      );
      if (!rpcErr) {
        claimedViaRpc = true;
        if (typeof rpcCount === "number" && rpcCount > 0) {
          claimedSlot = true;
        } else {
          await recordAttempt({
            userId: params.userId,
            promoCodeId: validPromo.id,
            attemptedCode: normalizedCode,
            outcome: "limit_reached",
            errorMessage: PROMO_MESSAGES.LIMIT_REACHED,
            now,
          });
          return {
            ok: false,
            outcome: "limit_reached",
            message: PROMO_MESSAGES.LIMIT_REACHED,
          };
        }
      } else if (rpcErr.code && rpcErr.code !== "42883" && rpcErr.code !== "PGRST202") {
        throw rpcErr;
      }
    } catch (rpcException) {
      const code = (rpcException as { code?: string } | null)?.code;
      if (code && code !== "42883" && code !== "PGRST202") {
        throw rpcException;
      }
    }

    if (!claimedViaRpc) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const { data: freshPromo } = await admin
          .from("promo_codes")
          .select("redemption_count, max_redemptions, is_active, deleted_at")
          .eq("id", validPromo.id)
          .single();
        if (
          !freshPromo ||
          freshPromo.deleted_at ||
          !freshPromo.is_active ||
          (freshPromo.max_redemptions !== null &&
            freshPromo.redemption_count >= freshPromo.max_redemptions)
        ) {
          await recordAttempt({
            userId: params.userId,
            promoCodeId: validPromo.id,
            attemptedCode: normalizedCode,
            outcome: "limit_reached",
            errorMessage: PROMO_MESSAGES.LIMIT_REACHED,
            now,
          });
          return {
            ok: false,
            outcome: "limit_reached",
            message: PROMO_MESSAGES.LIMIT_REACHED,
          };
        }
        const { data: casUpdated } = await admin
          .from("promo_codes")
          .update({
            redemption_count: freshPromo.redemption_count + 1,
            updated_at: now.toISOString(),
          })
          .eq("id", validPromo.id)
          .eq("redemption_count", freshPromo.redemption_count)
          .select("id")
          .maybeSingle();
        if (casUpdated?.id) {
          claimedSlot = true;
          break;
        }
      }
      if (!claimedSlot) {
        await recordAttempt({
          userId: params.userId,
          promoCodeId: validPromo.id,
          attemptedCode: normalizedCode,
          outcome: "limit_reached",
          errorMessage: PROMO_MESSAGES.LIMIT_REACHED,
          now,
        });
        return {
          ok: false,
          outcome: "limit_reached",
          message: PROMO_MESSAGES.LIMIT_REACHED,
        };
      }
    }

    // 4. Compute exact UTC start & expiration timestamps starting right now
    const durationDays =
      validPromo.benefit_type === "subscription_discount"
        ? Math.max(1, validPromo.access_duration_days || 30)
        : Math.max(0, validPromo.access_duration_days);
    const { accessStartAt, accessExpiresAt } = computePromotionalWindow(now, durationDays);

    const userEmail =
      (profile as { email?: string } | null)?.email || params.userEmail || "";
    const userName = (profile as { full_name?: string } | null)?.full_name || "";

    // 5. Insert redemption first (UNIQUE(promo_code_id, user_id) enforces zero duplicate redemptions!)
    const { data: insertedRedemption, error: insertErr } = await admin
      .from("promo_code_redemptions")
      .insert({
        promo_code_id: validPromo.id,
        promo_code_text: validPromo.code,
        user_id: params.userId,
        user_email: userEmail,
        user_name: userName,
        benefit_type: validPromo.benefit_type,
        access_duration_days: validPromo.access_duration_days,
        discount_percentage: validPromo.discount_percentage,
        custom_reward_label: validPromo.custom_reward_label,
        redeemed_at: now.toISOString(),
        access_start_at: accessStartAt.toISOString(),
        access_expires_at: accessExpiresAt.toISOString(),
        redemption_status: "active",
      })
      .select("*")
      .single();

    if (insertErr) {
      await releaseClaimedSlot();
      if (insertErr.code === "23505") {
        await recordAttempt({
          userId: params.userId,
          promoCodeId: validPromo.id,
          attemptedCode: normalizedCode,
          outcome: "already_redeemed",
          errorMessage: PROMO_MESSAGES.ALREADY_REDEEMED,
          now,
        });
        return {
          ok: false,
          outcome: "already_redeemed",
          message: PROMO_MESSAGES.ALREADY_REDEEMED,
        };
      }
      throw new Error(insertErr.message || "Could not redeem promo code. Please try again.");
    }

    // 6. redemption_count was already incremented atomically in step 3

    // 7. Create a promotional subscription record in `public.subscriptions` when benefit grants premium access.
    //    NEVER overwrites or cancels any existing active paid subscription!
    let createdSubscriptionId: string | null = null;
    const grantsPremiumAccess =
      validPromo.benefit_type === "free_premium" ||
      (validPromo.benefit_type === "custom_reward" && validPromo.access_duration_days > 0);

    if (grantsPremiumAccess && durationDays > 0) {
      const promoSubPayload = {
        user_id: params.userId,
        plan_id: null as string | null,
        payment_id: null as string | null,
        plan_name: `Promotional Access (${validPromo.code})`,
        price_ugx: 0,
        duration_days: durationDays,
        starts_at: accessStartAt.toISOString(),
        expires_at: accessExpiresAt.toISOString(),
        subscription_type: "promotional",
        subscription_status: "active",
        promo_code_id: validPromo.id,
        payment_reference: `PROMO:${validPromo.code}`,
      };

      const { data: subRow, error: subErr } = await admin
        .from("subscriptions")
        .insert(promoSubPayload)
        .select("id")
        .maybeSingle();

      if (subRow?.id) {
        createdSubscriptionId = subRow.id;
      } else if (subErr) {
        // Fallback if `plan_id` is still NOT NULL on an older database before ALTER TABLE ran
        const { data: fallbackPlan } = await admin
          .from("subscription_plans")
          .select("id")
          .order("sort_order", { ascending: true })
          .limit(1)
          .maybeSingle();
        if (fallbackPlan?.id) {
          const { data: retrySub } = await admin
            .from("subscriptions")
            .insert({
              ...promoSubPayload,
              plan_id: fallbackPlan.id,
            })
            .select("id")
            .maybeSingle();
          if (retrySub?.id) createdSubscriptionId = retrySub.id;
        }
      }

      if (createdSubscriptionId) {
        await admin
          .from("promo_code_redemptions")
          .update({ subscription_id: createdSubscriptionId })
          .eq("id", insertedRedemption.id);
      }

      invalidatePreviewGateCache(params.userId);
    }

    // 8. Mark onboarding popup as redeemed so it is never shown again
    await admin.from("user_promo_onboarding").upsert(
      {
        user_id: params.userId,
        prompt_status: "redeemed",
        redeemed_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      { onConflict: "user_id" },
    );

    const successMsg = formatPromoSuccessMessage(validPromo);
    await recordAttempt({
      userId: params.userId,
      promoCodeId: validPromo.id,
      attemptedCode: normalizedCode,
      outcome: "success",
      errorMessage: null,
      now,
    });

    return {
      ok: true,
      outcome: "success",
      message: successMsg,
      redemption: {
        id: insertedRedemption.id,
        promoCode: validPromo.code,
        benefitType: validPromo.benefit_type,
        accessDurationDays: durationDays,
        discountPercentage: validPromo.discount_percentage,
        customRewardLabel: validPromo.custom_reward_label,
        redeemedAt: now.toISOString(),
        accessStartAt: accessStartAt.toISOString(),
        accessExpiresAt: accessExpiresAt.toISOString(),
      },
    };
  };

  // Chain locks in canonical order
  if (lockKeys.length === 2) {
    return withPromoLock(lockKeys[0]!, () => withPromoLock(lockKeys[1]!, runWithLocks));
  }
  return withPromoLock(lockKeys[0]!, runWithLocks);
}

/**
 * Returns the user's active unused subscription discount promo (if any) for server-side checkout pricing.
 */
export async function getActiveUserDiscountPromoServer(
  userId: string,
  now = new Date(),
): Promise<{
  redemptionId: string;
  promoCodeId: string;
  promoCode: string;
  discountPercentage: number;
  expiresAt: string;
} | null> {
  const ready = await ensurePromoSchema();
  if (!ready) return null;
  const admin = await getAdminClient();
  const { data } = await admin
    .from("promo_code_redemptions")
    .select("*")
    .eq("user_id", userId)
    .eq("benefit_type", "subscription_discount")
    .eq("redemption_status", "active")
    .order("redeemed_at", { ascending: false })
    .limit(5);

  for (const row of (data ?? []) as PromoRedemptionRecord[]) {
    if (
      resolveEffectiveRedemptionStatus(row, now) === "active" &&
      (row.discount_percentage ?? 0) > 0
    ) {
      return {
        redemptionId: row.id,
        promoCodeId: row.promo_code_id,
        promoCode: row.promo_code_text,
        discountPercentage: row.discount_percentage!,
        expiresAt: row.access_expires_at,
      };
    }
  }
  return null;
}

/**
 * Atomically reserves an active subscription_discount redemption for a single checkout payment.
 * Returns false if another concurrent checkout already reserved or applied the redemption.
 */
export async function reserveDiscountPromoForPaymentServer(
  redemptionId: string,
  paymentId: string,
): Promise<boolean> {
  const ready = await ensurePromoSchema();
  if (!ready) return false;
  const admin = await getAdminClient();
  const { data, error } = await admin
    .from("promo_code_redemptions")
    .update({
      redemption_status: "reserved",
      reserved_payment_id: paymentId,
    })
    .eq("id", redemptionId)
    .eq("redemption_status", "active")
    .select("id")
    .maybeSingle();
  if (error) return false;
  return Boolean(data?.id);
}

/** Releases a reserved subscription_discount redemption back to active if its tied payment fails. */
export async function releaseReservedDiscountPromoServer(
  redemptionId: string,
  paymentId: string,
): Promise<void> {
  const ready = await ensurePromoSchema();
  if (!ready) return;
  const admin = await getAdminClient();
  await admin
    .from("promo_code_redemptions")
    .update({
      redemption_status: "active",
      reserved_payment_id: null,
    })
    .eq("id", redemptionId)
    .eq("redemption_status", "reserved")
    .eq("reserved_payment_id", paymentId);
}

/** Marks a redeemed subscription_discount promo as applied once MarzPay confirms the discounted payment. */
export async function markDiscountPromoAppliedServer(
  redemptionId: string,
  paymentId?: string,
): Promise<void> {
  const ready = await ensurePromoSchema();
  if (!ready) return;
  const admin = await getAdminClient();
  let query = admin
    .from("promo_code_redemptions")
    .update({ redemption_status: "applied", reserved_payment_id: null })
    .eq("id", redemptionId)
    .in("redemption_status", ["active", "reserved"]);
  if (paymentId) {
    query = query.or(`reserved_payment_id.is.null,reserved_payment_id.eq.${paymentId}`);
  }
  await query;
}

// ---------------------------------------------------------------------------
// Admin Dashboard Operations & Analytics
// ---------------------------------------------------------------------------

export type AdminPromoDashboardData = {
  schemaReady: boolean;
  missingTables: string[];
  lastSyncError: string | null;
  setupSql: string;
  analytics: PromoAnalyticsSummary;
  promoCodes: PromoCodeRecord[];
  redemptions: Array<PromoRedemptionRecord & { effective_status: string }>;
  failedAttempts: Array<PromoAttemptRecord & { user_email: string }>;
};

export async function getAdminPromoDashboardServer(): Promise<AdminPromoDashboardData> {
  const ready = await ensurePromoSchema();
  if (!ready) {
    return {
      schemaReady: false,
      missingTables: [..._missingTables],
      lastSyncError: _lastSyncError,
      setupSql: PROMO_SETUP_SQL,
      analytics: computePromoAnalytics([], [], []),
      promoCodes: [],
      redemptions: [],
      failedAttempts: [],
    };
  }

  const now = new Date();
  await expireStalePromotionalAccessServer(undefined, now);

  const admin = await getAdminClient();
  const [codesRes, redemptionsRes, attemptsRes] = await Promise.all([
    admin.from("promo_codes").select("*").order("created_at", { ascending: false }).limit(200),
    admin
      .from("promo_code_redemptions")
      .select("*")
      .order("redeemed_at", { ascending: false })
      .limit(500),
    admin
      .from("promo_redemption_attempts")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(500),
  ]);

  const rawRedemptions = (redemptionsRes?.data ?? []) as PromoRedemptionRecord[];
  const attempts = (attemptsRes?.data ?? []) as PromoAttemptRecord[];
  const failedRaw = attempts.filter((a) => a.outcome !== "success").slice(0, 100);

  // Only look up profiles for users missing cached email/name on redemption rows or present in failed attempts
  const missingProfileIds = new Set<string>();
  for (const r of rawRedemptions) {
    if ((!r.user_email || !r.user_name) && r.user_id) missingProfileIds.add(r.user_id);
  }
  for (const a of failedRaw) {
    if (a.user_id) missingProfileIds.add(a.user_id);
  }

  const profileMap = new Map<string, { email: string; full_name: string }>();
  if (missingProfileIds.size > 0) {
    const { data: profs } = await admin
      .from("profiles")
      .select("id, email, full_name")
      .in("id", [...missingProfileIds].slice(0, 400));
    for (const p of (profs ?? []) as Array<{ id: string; email?: string; full_name?: string }>) {
      profileMap.set(p.id, { email: p.email ?? "", full_name: p.full_name ?? "" });
    }
  }

  const allCodes = (codesRes?.data ?? []) as PromoCodeRecord[];
  const redemptions = rawRedemptions.map((r) => {
    const prof = profileMap.get(r.user_id);
    return {
      ...r,
      user_email: r.user_email || prof?.email || "",
      user_name: r.user_name || prof?.full_name || "",
      effective_status: resolveEffectiveRedemptionStatus(r, now),
    };
  });

  const analytics = computePromoAnalytics(allCodes, redemptions, attempts, now);
  const failedAttempts = failedRaw.map((a) => ({
    ...a,
    user_email: profileMap.get(a.user_id)?.email || a.user_id.slice(0, 8),
  }));

  return {
    schemaReady: true,
    missingTables: [],
    lastSyncError: null,
    setupSql: PROMO_SETUP_SQL,
    analytics,
    promoCodes: allCodes.filter((c) => !c.deleted_at),
    redemptions,
    failedAttempts,
  };
}

export type PromoCodeMutationInput = {
  code: string;
  description: string;
  benefit_type: PromoBenefitType;
  access_duration_days: number;
  discount_percentage: number | null;
  custom_reward_label: string | null;
  start_date: string | null;
  expiration_date: string | null;
  max_redemptions: number | null;
  new_users_only: boolean;
  is_active: boolean;
};

export async function adminCreatePromoCodeServer(
  adminUserId: string,
  input: PromoCodeMutationInput,
): Promise<PromoCodeRecord> {
  const ready = await ensurePromoSchema();
  if (!ready) {
    throw new Error("Promo database tables are not ready yet. Run Promo SQL sync first.");
  }

  const normalized = normalizePromoCode(input.code);
  if (!isValidPromoCodeFormat(normalized)) {
    throw new Error("Promo code must be 2–32 characters using letters, numbers, hyphens, or underscores.");
  }

  if (input.benefit_type === "free_premium" && input.access_duration_days < 1) {
    throw new Error("Free Premium Access requires a duration of at least 1 day.");
  }
  if (
    input.benefit_type === "subscription_discount" &&
    (input.discount_percentage === null || input.discount_percentage < 1 || input.discount_percentage > 100)
  ) {
    throw new Error("Subscription Discount requires a discount percentage between 1% and 100%.");
  }
  if (
    input.start_date &&
    input.expiration_date &&
    new Date(input.expiration_date).getTime() <= new Date(input.start_date).getTime()
  ) {
    throw new Error("Expiration date must be after the start date.");
  }

  const admin = await getAdminClient();
  const nowIso = new Date().toISOString();

  // If a soft-deleted code with the same name exists, reject or instruct admin to use a new name so audit trails stay unambiguous
  const { data: existing } = await admin
    .from("promo_codes")
    .select("id, deleted_at")
    .eq("code", normalized)
    .maybeSingle();

  if (existing && !existing.deleted_at) {
    throw new Error(`Promo code "${normalized}" already exists.`);
  }

  if (existing && existing.deleted_at) {
    // Reactivate with clean updated configuration while preserving past redemption rows
    const { data: revived, error: reviveErr } = await admin
      .from("promo_codes")
      .update({
        description: input.description.trim(),
        benefit_type: input.benefit_type,
        access_duration_days: Math.max(0, Math.floor(input.access_duration_days)),
        discount_percentage:
          input.benefit_type === "subscription_discount" ? input.discount_percentage : null,
        custom_reward_label:
          input.benefit_type === "custom_reward" ? (input.custom_reward_label?.trim() || null) : null,
        start_date: input.start_date,
        expiration_date: input.expiration_date,
        max_redemptions: input.max_redemptions,
        new_users_only: input.new_users_only,
        is_active: input.is_active,
        deleted_at: null,
        updated_at: nowIso,
      })
      .eq("id", existing.id)
      .select("*")
      .single();
    if (reviveErr || !revived) {
      throw new Error(reviveErr?.message || "Could not create promo code.");
    }
    return revived as PromoCodeRecord;
  }

  const { data, error } = await admin
    .from("promo_codes")
    .insert({
      code: normalized,
      description: input.description.trim(),
      benefit_type: input.benefit_type,
      access_duration_days: Math.max(0, Math.floor(input.access_duration_days)),
      discount_percentage:
        input.benefit_type === "subscription_discount" ? input.discount_percentage : null,
      custom_reward_label:
        input.benefit_type === "custom_reward" ? (input.custom_reward_label?.trim() || null) : null,
      start_date: input.start_date,
      expiration_date: input.expiration_date,
      max_redemptions: input.max_redemptions,
      redemption_count: 0,
      new_users_only: input.new_users_only,
      is_active: input.is_active,
      deleted_at: null,
      created_by: adminUserId,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select("*")
    .single();

  if (error || !data) {
    if (error?.code === "23505") {
      throw new Error(`Promo code "${normalized}" already exists.`);
    }
    throw new Error(error?.message || "Could not create promo code.");
  }

  return data as PromoCodeRecord;
}

export type PromoCodeUpdatePatch = {
  [K in keyof PromoCodeMutationInput]?: PromoCodeMutationInput[K] | undefined;
};

export async function adminUpdatePromoCodeServer(
  promoId: string,
  input: PromoCodeUpdatePatch,
): Promise<PromoCodeRecord> {
  const ready = await ensurePromoSchema();
  if (!ready) {
    throw new Error("Promo database tables are not ready yet.");
  }

  const admin = await getAdminClient();
  const { data: current, error: loadErr } = await admin
    .from("promo_codes")
    .select("*")
    .eq("id", promoId)
    .maybeSingle();

  if (loadErr || !current || current.deleted_at) {
    throw new Error("Promo code not found.");
  }

  const patch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };

  if (input.code !== undefined) {
    const normalized = normalizePromoCode(input.code);
    if (!isValidPromoCodeFormat(normalized)) {
      throw new Error("Promo code must be 2–32 characters using letters, numbers, hyphens, or underscores.");
    }
    if (normalized !== current.code) {
      const { data: dup } = await admin
        .from("promo_codes")
        .select("id")
        .eq("code", normalized)
        .maybeSingle();
      if (dup && dup.id !== promoId) {
        throw new Error(`Promo code "${normalized}" is already in use.`);
      }
      patch["code"] = normalized;
    }
  }

  if (input.description !== undefined) patch["description"] = input.description.trim();
  if (input.benefit_type !== undefined) patch["benefit_type"] = input.benefit_type;
  if (input.access_duration_days !== undefined) {
    patch["access_duration_days"] = Math.max(0, Math.floor(input.access_duration_days));
  }
  if (input.discount_percentage !== undefined) {
    patch["discount_percentage"] = input.discount_percentage;
  }
  if (input.custom_reward_label !== undefined) {
    patch["custom_reward_label"] = input.custom_reward_label?.trim() || null;
  }
  if (input.start_date !== undefined) patch["start_date"] = input.start_date;
  if (input.expiration_date !== undefined) patch["expiration_date"] = input.expiration_date;
  if (input.max_redemptions !== undefined) patch["max_redemptions"] = input.max_redemptions;
  if (input.new_users_only !== undefined) patch["new_users_only"] = input.new_users_only;
  if (input.is_active !== undefined) patch["is_active"] = input.is_active;

  const effBenefit = (patch["benefit_type"] ?? current.benefit_type) as PromoBenefitType;
  const effDays = Number(patch["access_duration_days"] ?? current.access_duration_days);
  const effDiscount = (patch["discount_percentage"] !== undefined
    ? patch["discount_percentage"]
    : current.discount_percentage) as number | null;

  if (effBenefit === "free_premium" && effDays < 1) {
    throw new Error("Free Premium Access requires a duration of at least 1 day.");
  }
  if (
    effBenefit === "subscription_discount" &&
    (effDiscount === null || effDiscount < 1 || effDiscount > 100)
  ) {
    throw new Error("Subscription Discount requires a percentage between 1% and 100%.");
  }

  const effStart = (patch["start_date"] !== undefined ? patch["start_date"] : current.start_date) as
    | string
    | null;
  const effExp = (patch["expiration_date"] !== undefined
    ? patch["expiration_date"]
    : current.expiration_date) as string | null;
  if (effStart && effExp && new Date(effExp).getTime() <= new Date(effStart).getTime()) {
    throw new Error("Expiration date must be after the start date.");
  }

  // Disabling a promo code ONLY blocks new redemptions — existing redeemers keep access until original expiry!
  const { data: updated, error: updateErr } = await admin
    .from("promo_codes")
    .update(patch)
    .eq("id", promoId)
    .select("*")
    .single();

  if (updateErr || !updated) {
    throw new Error(updateErr?.message || "Could not update promo code.");
  }

  return updated as PromoCodeRecord;
}

/**
 * Safely deletes a promo code while preserving all redemption records for audit purposes
 * (uses soft-delete when redemptions exist, or soft-deletes consistently so audit logs never break).
 */
export async function adminDeletePromoCodeServer(
  promoId: string,
): Promise<{ ok: true; preservedRedemptions: number }> {
  const ready = await ensurePromoSchema();
  if (!ready) throw new Error("Promo database tables are not ready yet.");
  const admin = await getAdminClient();

  const { data: redemptions } = await admin
    .from("promo_code_redemptions")
    .select("id")
    .eq("promo_code_id", promoId);

  const count = (redemptions ?? []).length;
  const nowIso = new Date().toISOString();

  // Always soft-delete (marks inactive + deleted_at) to preserve audit trail & prevent default re-seeding
  const { error } = await admin
    .from("promo_codes")
    .update({
      is_active: false,
      deleted_at: nowIso,
      updated_at: nowIso,
    })
    .eq("id", promoId);

  if (error) {
    throw new Error(error.message || "Could not delete promo code.");
  }

  return { ok: true, preservedRedemptions: count };
}

/**
 * Explicitly revokes a user's active promotional access (admin-only override).
 * Paid subscriptions remain completely untouched.
 */
export async function adminRevokePromoRedemptionServer(
  adminUserId: string,
  redemptionId: string,
  reason?: string,
): Promise<{ ok: true }> {
  const ready = await ensurePromoSchema();
  if (!ready) throw new Error("Promo database tables are not ready yet.");
  const admin = await getAdminClient();

  const { data: redemption, error: loadErr } = await admin
    .from("promo_code_redemptions")
    .select("*")
    .eq("id", redemptionId)
    .maybeSingle();

  if (loadErr || !redemption) {
    throw new Error("Redemption record not found.");
  }

  const nowIso = new Date().toISOString();
  await admin
    .from("promo_code_redemptions")
    .update({
      redemption_status: "revoked",
      revoked_at: nowIso,
      revoked_by: adminUserId,
      notes: reason?.trim() || "Revoked by administrator",
    })
    .eq("id", redemptionId);

  if (redemption.subscription_id) {
    try {
      await admin
        .from("subscriptions")
        .update({
          subscription_status: "revoked",
          expires_at: nowIso,
          cancelled_at: nowIso,
        })
        .eq("id", redemption.subscription_id);
    } catch {
      // Non-fatal if subscriptions table doesn't yet have subscription_status column
    }
  }

  invalidatePreviewGateCache(redemption.user_id);
  return { ok: true };
}

export type PromoSchemaSyncResult = {
  ok: boolean;
  schemaReady: boolean;
  missingTables: string[];
  error: string | null;
};

export async function syncPromoSchemaServer(): Promise<PromoSchemaSyncResult> {
  _schemaVerified = false;
  _lastPgFailureAt = 0;
  const ready = await ensurePromoSchema({ force: true });
  return {
    ok: ready,
    schemaReady: ready,
    missingTables: [..._missingTables],
    error: ready ? null : _lastSyncError,
  };
}
