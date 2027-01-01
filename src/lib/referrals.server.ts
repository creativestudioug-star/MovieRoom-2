// Server-only Refer & Earn rewards engine, anti-fraud enforcement, withdrawal ledger,
// admin analytics, and audit logging.
// SECURITY: Never import this file in client/browser code.

import crypto from "node:crypto";
import { executeDatabaseSql, getDatabaseUrl } from "./db.server";
import {
  buildReferralCodeCandidate,
  buildReferralLink,
  buildWhatsAppShareUrl,
  computeReferralAnalytics,
  computeReferralBalances,
  DEFAULT_REFERRAL_SETTINGS,
  evaluateReferralRewardEligibility,
  isValidReferralCodeFormat,
  maskReferredUserLabel,
  normalizeReferralCode,
  validateWithdrawalRequest,
  type MobileMoneyNetwork,
  type ReferralAnalytics,
  type ReferralAuditLogRow,
  type ReferralBalanceSummary,
  type ReferralCodeRow,
  type ReferralRewardRow,
  type ReferralRewardStatus,
  type ReferralRow,
  type ReferralSettings,
  type ReferralWithdrawalRow,
  type ReferralWithdrawalStatus,
} from "./referral-rules";

export const REQUIRED_REFERRAL_TABLES = [
  "referral_settings",
  "referral_codes",
  "referrals",
  "referral_rewards",
  "referral_withdrawals",
  "referral_audit_logs",
] as const;

export const REFERRAL_SETUP_SQL = `-- Movie Room Refer & Earn — Idempotent Supabase / PostgreSQL Setup SQL
-- Safe to run multiple times in Supabase SQL Editor or via automatic DATABASE_URL sync.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.referral_settings (
  id text PRIMARY KEY DEFAULT 'default',
  is_enabled boolean NOT NULL DEFAULT true,
  reward_amount integer NOT NULL DEFAULT 500 CHECK (reward_amount >= 0),
  currency text NOT NULL DEFAULT 'UGX',
  minimum_withdrawal integer NOT NULL DEFAULT 2000 CHECK (minimum_withdrawal >= 0),
  withdrawals_enabled boolean NOT NULL DEFAULT true,
  qualifying_subscription_plans jsonb NOT NULL DEFAULT '[]'::jsonb,
  first_subscription_only boolean NOT NULL DEFAULT true,
  manual_review_required boolean NOT NULL DEFAULT false,
  campaign_start_date timestamptz NULL,
  campaign_end_date timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS is_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS reward_amount integer NOT NULL DEFAULT 500;
ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'UGX';
ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS minimum_withdrawal integer NOT NULL DEFAULT 2000;
ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS withdrawals_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS qualifying_subscription_plans jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS first_subscription_only boolean NOT NULL DEFAULT true;
ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS manual_review_required boolean NOT NULL DEFAULT false;
ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS campaign_start_date timestamptz NULL;
ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS campaign_end_date timestamptz NULL;
ALTER TABLE public.referral_settings ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

INSERT INTO public.referral_settings (id, is_enabled, reward_amount, currency, minimum_withdrawal, withdrawals_enabled, qualifying_subscription_plans, first_subscription_only, manual_review_required)
VALUES ('default', true, 500, 'UGX', 2000, true, '[]'::jsonb, true, false)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.referral_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE,
  referral_code text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_referral_codes_code ON public.referral_codes (referral_code);

CREATE TABLE IF NOT EXISTS public.referrals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_user_id uuid NOT NULL,
  referred_user_id uuid NOT NULL UNIQUE,
  referral_code text NOT NULL,
  registration_date timestamptz NOT NULL DEFAULT now(),
  subscription_status text NOT NULL DEFAULT 'registered',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT referrals_no_self_ref CHECK (referrer_user_id <> referred_user_id)
);

ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS registration_date timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS subscription_status text NOT NULL DEFAULT 'registered';

CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON public.referrals (referrer_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.referral_rewards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_user_id uuid NOT NULL,
  referred_user_id uuid NOT NULL,
  subscription_id uuid NOT NULL UNIQUE,
  payment_id uuid NULL,
  amount integer NOT NULL CHECK (amount >= 0),
  currency text NOT NULL DEFAULT 'UGX',
  status text NOT NULL DEFAULT 'approved',
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz NULL,
  CONSTRAINT referral_rewards_no_self CHECK (referrer_user_id <> referred_user_id)
);

ALTER TABLE public.referral_rewards ADD COLUMN IF NOT EXISTS payment_id uuid NULL;
ALTER TABLE public.referral_rewards ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'UGX';
ALTER TABLE public.referral_rewards ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'approved';
ALTER TABLE public.referral_rewards ADD COLUMN IF NOT EXISTS notes text NULL;
ALTER TABLE public.referral_rewards ADD COLUMN IF NOT EXISTS paid_at timestamptz NULL;

CREATE INDEX IF NOT EXISTS idx_referral_rewards_referrer ON public.referral_rewards (referrer_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_referral_rewards_referred ON public.referral_rewards (referred_user_id);

CREATE TABLE IF NOT EXISTS public.referral_withdrawals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  amount integer NOT NULL CHECK (amount > 0),
  payment_network text NOT NULL,
  phone_number text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  transaction_reference text NULL,
  admin_notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz NULL
);

ALTER TABLE public.referral_withdrawals ADD COLUMN IF NOT EXISTS transaction_reference text NULL;
ALTER TABLE public.referral_withdrawals ADD COLUMN IF NOT EXISTS admin_notes text NULL;
ALTER TABLE public.referral_withdrawals ADD COLUMN IF NOT EXISTS processed_at timestamptz NULL;

CREATE INDEX IF NOT EXISTS idx_referral_withdrawals_user ON public.referral_withdrawals (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_referral_withdrawals_status ON public.referral_withdrawals (status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.referral_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid NOT NULL,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_referral_audit_logs_time ON public.referral_audit_logs (created_at DESC);

-- Enable Row Level Security (server-side service_role bypasses RLS; blocks unauthenticated anon writes)
ALTER TABLE public.referral_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_rewards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_withdrawals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_audit_logs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT USAGE ON SCHEMA public TO service_role;
    GRANT ALL ON TABLE public.referral_settings TO service_role;
    GRANT ALL ON TABLE public.referral_codes TO service_role;
    GRANT ALL ON TABLE public.referrals TO service_role;
    GRANT ALL ON TABLE public.referral_rewards TO service_role;
    GRANT ALL ON TABLE public.referral_withdrawals TO service_role;
    GRANT ALL ON TABLE public.referral_audit_logs TO service_role;
  END IF;
END $$;

-- Immediately refresh Supabase PostgREST schema cache so API queries see the new tables right away
NOTIFY pgrst, 'reload schema';`;

// ---------------------------------------------------------------------------
// Schema readiness & concurrency locks
// ---------------------------------------------------------------------------

const PG_RETRY_COOLDOWN_MS = 30_000;

let _schemaVerified = false;
let _tablesAvailable = true;
let _inFlightSchemaCheck: Promise<boolean> | null = null;
let _lastPgFailureAt = 0;
let _lastSyncError: string | null = null;
let _missingTables: string[] = [];

const userLocks = new Map<string, Promise<unknown>>();

async function withUserReferralLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = userLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  userLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (userLocks.get(key) === chained) {
      userLocks.delete(key);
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

async function probeReferralTablesViaSupabase(): Promise<{
  ready: boolean;
  missingTables: string[];
  probeError: string | null;
}> {
  try {
    const admin = await getAdminClient();
    const checks = await Promise.all(
      REQUIRED_REFERRAL_TABLES.map(async (table) => {
        try {
          const res = await admin.from(table).select("id").limit(1);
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
    return {
      ready: missing.length === 0,
      missingTables: missing,
      probeError: firstErr,
    };
  } catch (err) {
    return {
      ready: false,
      missingTables: [...REQUIRED_REFERRAL_TABLES],
      probeError: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function ensureReferralSchema(options?: { force?: boolean }): Promise<boolean> {
  const force = Boolean(options?.force);

  // Fast path: once all 6 tables are confirmed live, skip re-probing unless forced
  if (!force && _schemaVerified && _tablesAvailable) {
    return true;
  }

  // Deduplicate concurrent in-flight checks on Node, but never share I/O Promises across Cloudflare Workers requests
  const isWorkersRuntime =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
  if (!force && !isWorkersRuntime && _inFlightSchemaCheck) {
    return _inFlightSchemaCheck;
  }

  const runCheck = (async (): Promise<boolean> => {
    // 1. Always probe Supabase REST first — if the admin ran SQL manually in Supabase SQL Editor,
    //    this immediately detects the tables and clears any previous failure state!
    const initialProbe = await probeReferralTablesViaSupabase();
    if (initialProbe.ready) {
      _schemaVerified = true;
      _tablesAvailable = true;
      _missingTables = [];
      _lastSyncError = null;
      return true;
    }

    _missingTables = initialProbe.missingTables;

    // 2. Attempt automatic PostgreSQL sync via DATABASE_URL (with automatic IPv4 Supavisor pooler fallback)
    if (!getDatabaseUrl()) {
      _tablesAvailable = false;
      _lastSyncError =
        "DATABASE_URL is not configured on the server, so automatic SQL sync could not connect to PostgreSQL. Either set DATABASE_URL (Supabase Transaction Pooler URI) or run the Referral Setup SQL once in Supabase SQL Editor.";
      return false;
    }

    if (!force && _lastPgFailureAt > 0 && Date.now() - _lastPgFailureAt < PG_RETRY_COOLDOWN_MS) {
      _tablesAvailable = false;
      return false;
    }

    const sqlResult = await executeDatabaseSql(REFERRAL_SETUP_SQL);
    if (!sqlResult.ok) {
      _lastPgFailureAt = Date.now();
      _tablesAvailable = false;
      _lastSyncError = sqlResult.error;
      return false;
    }

    _lastPgFailureAt = 0;

    // Give Supabase PostgREST a moment to process `NOTIFY pgrst, 'reload schema'` and re-probe
    for (let attempt = 0; attempt < 3; attempt++) {
      const postProbe = await probeReferralTablesViaSupabase();
      if (postProbe.ready) {
        _schemaVerified = true;
        _tablesAvailable = true;
        _missingTables = [];
        _lastSyncError = null;
        return true;
      }
      _missingTables = postProbe.missingTables;
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    }

    // SQL ran cleanly in Postgres, PostgREST schema cache may still be refreshing
    _schemaVerified = true;
    _tablesAvailable = true;
    _missingTables = [];
    _lastSyncError = null;
    return true;
  })();

  if (!force) {
    _inFlightSchemaCheck = runCheck.finally(() => {
      if (_inFlightSchemaCheck === runCheck) {
        _inFlightSchemaCheck = null;
      }
    });
    return _inFlightSchemaCheck;
  }

  return runCheck;
}

export type ReferralSchemaSyncResult = {
  tablesReady: boolean;
  missingTables: string[];
  syncError: string | null;
  databaseUrlConfigured: boolean;
  method: "already-synced" | "postgres-auto-sync" | "manual-sql-required";
};

export async function syncReferralSchemaServer(
  adminUserId: string,
): Promise<ReferralSchemaSyncResult> {
  const before = await probeReferralTablesViaSupabase();
  if (before.ready) {
    _schemaVerified = true;
    _tablesAvailable = true;
    _missingTables = [];
    _lastSyncError = null;
    return {
      tablesReady: true,
      missingTables: [],
      syncError: null,
      databaseUrlConfigured: getDatabaseUrl() !== null,
      method: "already-synced",
    };
  }

  const ready = await ensureReferralSchema({ force: true });
  if (ready) {
    await writeReferralAuditLog({
      actorUserId: adminUserId,
      action: "schema_synced",
      targetType: "referral_schema",
      targetId: "public",
      details: { createdTables: before.missingTables },
    });
    return {
      tablesReady: true,
      missingTables: [],
      syncError: null,
      databaseUrlConfigured: getDatabaseUrl() !== null,
      method: "postgres-auto-sync",
    };
  }

  return {
    tablesReady: false,
    missingTables: [..._missingTables],
    syncError: _lastSyncError,
    databaseUrlConfigured: getDatabaseUrl() !== null,
    method: "manual-sql-required",
  };
}

export function _resetReferralSchemaCacheForTests(): void {
  _schemaVerified = false;
  _inFlightSchemaCheck = null;
  _lastPgFailureAt = 0;
  _tablesAvailable = true;
  _lastSyncError = null;
  _missingTables = [];
}

function normalizeSettingsRow(row: Record<string, unknown> | null | undefined): ReferralSettings {
  if (!row) return { ...DEFAULT_REFERRAL_SETTINGS };
  const plansRaw = row["qualifying_subscription_plans"];
  const qualifying_subscription_plans = Array.isArray(plansRaw)
    ? plansRaw.map((x) => String(x)).filter(Boolean)
    : [];
  return {
    id: String(row["id"] ?? "default"),
    is_enabled: row["is_enabled"] !== false,
    reward_amount: Math.max(0, Math.floor(Number(row["reward_amount"] ?? 500))),
    currency: String(row["currency"] || "UGX"),
    minimum_withdrawal: Math.max(0, Math.floor(Number(row["minimum_withdrawal"] ?? 2000))),
    withdrawals_enabled: row["withdrawals_enabled"] !== false,
    qualifying_subscription_plans,
    first_subscription_only: row["first_subscription_only"] !== false,
    manual_review_required: Boolean(row["manual_review_required"] ?? false),
    campaign_start_date: row["campaign_start_date"] ? String(row["campaign_start_date"]) : null,
    campaign_end_date: row["campaign_end_date"] ? String(row["campaign_end_date"]) : null,
    updated_at: String(row["updated_at"] ?? new Date().toISOString()),
  };
}

export async function getReferralSettings(): Promise<ReferralSettings> {
  await ensureReferralSchema();
  const admin = await getAdminClient();
  const { data, error } = await admin
    .from("referral_settings")
    .select("*")
    .eq("id", "default")
    .maybeSingle();

  if (error) {
    if (isMissingTableError(error)) {
      _tablesAvailable = false;
      return { ...DEFAULT_REFERRAL_SETTINGS };
    }
    return { ...DEFAULT_REFERRAL_SETTINGS };
  }

  if (!data) {
    const initial = {
      ...DEFAULT_REFERRAL_SETTINGS,
      updated_at: new Date().toISOString(),
    };
    try {
      await admin.from("referral_settings").upsert(initial, { onConflict: "id" });
    } catch {
      // Initial seed is best-effort
    }
    return initial;
  }

  return normalizeSettingsRow(data);
}

export async function writeReferralAuditLog(params: {
  actorUserId: string;
  action: string;
  targetType: string;
  targetId: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  const admin = await getAdminClient();
  try {
    await admin.from("referral_audit_logs").insert({
      id: crypto.randomUUID(),
      actor_user_id: params.actorUserId,
      action: params.action,
      target_type: params.targetType,
      target_id: params.targetId,
      details: params.details ?? {},
      created_at: new Date().toISOString(),
    });
  } catch {
    // Audit logging is best-effort
  }
}

export type ReferralSettingsPatch = {
  [K in keyof Omit<ReferralSettings, "id" | "updated_at">]?: ReferralSettings[K] | undefined;
};

export async function updateReferralSettingsServer(
  adminUserId: string,
  patch: ReferralSettingsPatch,
): Promise<ReferralSettings> {
  const ready = await ensureReferralSchema();
  if (!ready && !_tablesAvailable) {
    throw new Error("Referral database tables are not initialized yet. Run the Referral Setup SQL in Supabase SQL Editor.");
  }
  const current = await getReferralSettings();
  const next: ReferralSettings = {
    id: "default",
    is_enabled: patch.is_enabled ?? current.is_enabled,
    reward_amount: Math.max(0, Math.floor(Number(patch.reward_amount ?? current.reward_amount))),
    currency: (patch.currency ?? current.currency ?? "UGX").trim().toUpperCase() || "UGX",
    minimum_withdrawal: Math.max(
      0,
      Math.floor(Number(patch.minimum_withdrawal ?? current.minimum_withdrawal)),
    ),
    withdrawals_enabled: patch.withdrawals_enabled ?? current.withdrawals_enabled,
    qualifying_subscription_plans: Array.isArray(patch.qualifying_subscription_plans)
      ? patch.qualifying_subscription_plans.map((x) => x.trim()).filter(Boolean)
      : current.qualifying_subscription_plans,
    first_subscription_only: patch.first_subscription_only ?? current.first_subscription_only,
    manual_review_required: patch.manual_review_required ?? current.manual_review_required,
    campaign_start_date:
      patch.campaign_start_date === undefined
        ? current.campaign_start_date
        : patch.campaign_start_date || null,
    campaign_end_date:
      patch.campaign_end_date === undefined
        ? current.campaign_end_date
        : patch.campaign_end_date || null,
    updated_at: new Date().toISOString(),
  };

  const admin = await getAdminClient();
  const { error } = await admin.from("referral_settings").upsert(next, { onConflict: "id" });
  if (error) {
    throw new Error(error.message || "Could not save referral settings");
  }

  await writeReferralAuditLog({
    actorUserId: adminUserId,
    action: "settings_updated",
    targetType: "referral_settings",
    targetId: "default",
    details: {
      is_enabled: next.is_enabled,
      reward_amount: next.reward_amount,
      minimum_withdrawal: next.minimum_withdrawal,
      withdrawals_enabled: next.withdrawals_enabled,
      first_subscription_only: next.first_subscription_only,
      manual_review_required: next.manual_review_required,
      qualifying_subscription_plans: next.qualifying_subscription_plans,
    },
  });

  return next;
}

/**
 * Guarantees every registered Movie Room user has a unique, permanent referral code.
 */
export async function getOrCreateUserReferralCode(userId: string): Promise<ReferralCodeRow> {
  await ensureReferralSchema();
  const admin = await getAdminClient();

  const existing = await admin
    .from("referral_codes")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (existing.data?.referral_code) {
    return existing.data as ReferralCodeRow;
  }
  if (existing.error && isMissingTableError(existing.error)) {
    // Graceful deterministic fallback code if table hasn't been created yet
    const fallbackCode = buildReferralCodeCandidate(
      "MR",
      crypto.createHash("sha256").update(userId).digest(),
    );
    return {
      id: userId,
      user_id: userId,
      referral_code: fallbackCode,
      created_at: new Date().toISOString(),
    };
  }

  const { data: profile } = await admin
    .from("profiles")
    .select("full_name, email")
    .eq("id", userId)
    .maybeSingle();

  const seed =
    (profile?.full_name as string | undefined) ||
    ((profile?.email as string | undefined)?.split("@")[0] ?? "MR");

  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = buildReferralCodeCandidate(seed, crypto.randomBytes(6));
    const row: ReferralCodeRow = {
      id: crypto.randomUUID(),
      user_id: userId,
      referral_code: candidate,
      created_at: new Date().toISOString(),
    };
    const { data: inserted, error } = await admin
      .from("referral_codes")
      .insert(row)
      .select("*")
      .maybeSingle();

    if (!error && inserted) {
      return inserted as ReferralCodeRow;
    }

    // Re-check in case a concurrent request created the code for this user
    const check = await admin
      .from("referral_codes")
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();
    if (check.data?.referral_code) {
      return check.data as ReferralCodeRow;
    }
  }

  throw new Error("Could not generate a unique referral code. Please try again.");
}

export async function validateReferralCodePublic(rawCode: string): Promise<{
  valid: boolean;
  code: string;
  referrerHint?: string;
  rewardAmount?: number;
  currency?: string;
  reason?: string;
}> {
  const code = normalizeReferralCode(rawCode);
  if (!isValidReferralCodeFormat(code)) {
    return { valid: false, code, reason: "Invalid referral code format." };
  }
  const settings = await getReferralSettings();
  if (!settings.is_enabled) {
    return { valid: false, code, reason: "Referral program is currently paused." };
  }
  const admin = await getAdminClient();
  const { data: codeRow, error } = await admin
    .from("referral_codes")
    .select("user_id, referral_code")
    .eq("referral_code", code)
    .maybeSingle();

  if (error || !codeRow) {
    return { valid: false, code, reason: "Referral code not found." };
  }

  const { data: profile } = await admin
    .from("profiles")
    .select("full_name")
    .eq("id", codeRow.user_id)
    .maybeSingle();

  return {
    valid: true,
    code: codeRow.referral_code,
    referrerHint: maskReferredUserLabel(profile?.full_name, codeRow.user_id),
    rewardAmount: settings.reward_amount,
    currency: settings.currency,
  };
}

/**
 * Attributes a newly registered user to a referrer code.
 * Enforces anti-fraud:
 * - Blocks self-referral (same user ID, email, or phone number)
 * - Blocks existing accounts claiming a referral after registration (> 24h old or already subscribed/paid)
 * - Enforces one referrer per referred user (`UNIQUE(referred_user_id)`)
 */
export async function registerReferralAttribution(params: {
  referredUserId: string;
  referralCode: string;
  referredEmail?: string | null;
  referredPhone?: string | null;
}): Promise<{ ok: boolean; reason: string; referralId?: string }> {
  const code = normalizeReferralCode(params.referralCode);
  if (!isValidReferralCodeFormat(code)) {
    return { ok: false, reason: "invalid-code" };
  }

  await ensureReferralSchema();
  const settings = await getReferralSettings();
  if (!settings.is_enabled) {
    return { ok: false, reason: "program-disabled" };
  }

  const admin = await getAdminClient();

  const { data: codeRow, error: codeErr } = await admin
    .from("referral_codes")
    .select("user_id, referral_code")
    .eq("referral_code", code)
    .maybeSingle();

  if (codeErr || !codeRow?.user_id) {
    return { ok: false, reason: "code-not-found" };
  }

  const referrerUserId = String(codeRow.user_id);

  // Anti-fraud 1: No self-referrals
  if (referrerUserId === params.referredUserId) {
    return { ok: false, reason: "self-referral-blocked" };
  }

  // Anti-fraud 2: Check existing attribution (one referrer per user)
  const { data: existingRef } = await admin
    .from("referrals")
    .select("id")
    .eq("referred_user_id", params.referredUserId)
    .maybeSingle();
  if (existingRef) {
    return { ok: false, reason: "already-attributed" };
  }

  // Anti-fraud 3: Check referrer & referred profiles (block same phone/email & existing accounts claiming late)
  const [{ data: referrerProfile }, { data: referredProfile }, { data: existingSubs }, { data: existingPayments }] =
    await Promise.all([
      admin.from("profiles").select("email, phone").eq("id", referrerUserId).maybeSingle(),
      admin.from("profiles").select("email, phone, created_at").eq("id", params.referredUserId).maybeSingle(),
      admin.from("subscriptions").select("id").eq("user_id", params.referredUserId).limit(1),
      admin.from("payments").select("id").eq("user_id", params.referredUserId).limit(1),
    ]);

  const refEmail = (params.referredEmail || referredProfile?.email || "").trim().toLowerCase();
  const ownerEmail = String(referrerProfile?.email ?? "").trim().toLowerCase();
  if (refEmail && ownerEmail && refEmail === ownerEmail) {
    return { ok: false, reason: "self-referral-blocked" };
  }

  const refPhone = (params.referredPhone || referredProfile?.phone || "").trim();
  const ownerPhone = String(referrerProfile?.phone ?? "").trim();
  if (refPhone && ownerPhone && refPhone === ownerPhone) {
    return { ok: false, reason: "self-referral-phone-match" };
  }

  // Existing account check: accounts that already have subscriptions/payments or are older than 24h cannot claim
  if ((existingSubs?.length ?? 0) > 0 || (existingPayments?.length ?? 0) > 0) {
    return { ok: false, reason: "existing-account-ineligible" };
  }
  if (referredProfile?.created_at) {
    const ageMs = Date.now() - new Date(String(referredProfile.created_at)).getTime();
    if (Number.isFinite(ageMs) && ageMs > 24 * 60 * 60 * 1000) {
      return { ok: false, reason: "existing-account-too-old" };
    }
  }

  const nowIso = new Date().toISOString();
  const id = crypto.randomUUID();
  const { error: insertErr } = await admin.from("referrals").insert({
    id,
    referrer_user_id: referrerUserId,
    referred_user_id: params.referredUserId,
    referral_code: codeRow.referral_code,
    registration_date: referredProfile?.created_at || nowIso,
    subscription_status: "registered",
    created_at: nowIso,
  });

  if (insertErr) {
    return { ok: false, reason: insertErr.code === "23505" ? "already-attributed" : "insert-failed" };
  }

  return { ok: true, reason: "attributed", referralId: id };
}

/**
 * Server-only hook called ONLY after MarzPay confirms a payment as `"successful"`
 * and a subscription row is activated in `public.subscriptions`.
 * Idempotent under concurrent webhook / polling calls.
 */
export async function processReferralRewardForSubscription(params: {
  referredUserId: string;
  subscriptionId: string;
  paymentId: string;
  planId: string | null;
  planCode?: string | null;
  paymentStatus: string;
  now?: Date;
}): Promise<{ issued: boolean; reason: string; rewardId?: string; amount?: number }> {
  if (params.paymentStatus !== "successful") {
    return { issued: false, reason: "payment-unconfirmed" };
  }

  return withUserReferralLock(`reward:${params.referredUserId}`, async () => {
    await ensureReferralSchema();
    const admin = await getAdminClient();

    // 1. Verify the payment is genuinely marked successful in DB (never trust caller alone)
    const { data: paymentRow } = await admin
      .from("payments")
      .select("id, user_id, status")
      .eq("id", params.paymentId)
      .maybeSingle();
    if (!paymentRow || paymentRow.status !== "successful" || paymentRow.user_id !== params.referredUserId) {
      return { issued: false, reason: "payment-not-verified-in-db" };
    }

    // 2. Find referral attribution for this user
    const { data: referral, error: refErr } = await admin
      .from("referrals")
      .select("*")
      .eq("referred_user_id", params.referredUserId)
      .maybeSingle();

    if (refErr || !referral) {
      return { issued: false, reason: "no-referral-attribution" };
    }

    const settings = await getReferralSettings();

    // 3. Check existing rewards for duplicate protection & first-subscription-only rule
    const [{ data: existingForSub }, { data: existingForUser }] = await Promise.all([
      admin
        .from("referral_rewards")
        .select("id")
        .eq("subscription_id", params.subscriptionId)
        .maybeSingle(),
      admin
        .from("referral_rewards")
        .select("id, status")
        .eq("referred_user_id", params.referredUserId),
    ]);

    const nonRejectedCount = (existingForUser ?? []).filter(
      (r: { status?: string }) => r.status !== "rejected" && r.status !== "reversed",
    ).length;

    const decision = evaluateReferralRewardEligibility({
      settings,
      referrerUserId: String(referral.referrer_user_id),
      referredUserId: params.referredUserId,
      planId: params.planId,
      planCode: params.planCode,
      paymentConfirmed: true,
      existingRewardCountForReferredUser: nonRejectedCount,
      existingRewardForSubscription: Boolean(existingForSub),
      now: params.now,
    });

    // Always mark referral row as subscribed once a confirmed subscription activates
    await admin
      .from("referrals")
      .update({ subscription_status: "subscribed" })
      .eq("id", referral.id);

    if (!decision.eligible) {
      return { issued: false, reason: decision.reason };
    }

    const nowIso = (params.now ?? new Date()).toISOString();
    const rewardId = crypto.randomUUID();
    const { error: insertErr } = await admin.from("referral_rewards").insert({
      id: rewardId,
      referrer_user_id: String(referral.referrer_user_id),
      referred_user_id: params.referredUserId,
      subscription_id: params.subscriptionId,
      payment_id: params.paymentId,
      amount: decision.rewardAmount,
      currency: settings.currency || "UGX",
      status: decision.initialStatus,
      notes: null,
      created_at: nowIso,
      paid_at: decision.initialStatus === "approved" ? nowIso : null,
    });

    if (insertErr) {
      if (insertErr.code === "23505") {
        return { issued: false, reason: "duplicate-subscription-reward" };
      }
      throw new Error(insertErr.message || "Failed to create referral reward");
    }

    return {
      issued: true,
      reason: "issued",
      rewardId,
      amount: decision.rewardAmount,
    };
  });
}

export type UserReferralHistoryItem = {
  id: string;
  referredUserLabel: string;
  registrationDate: string;
  subscriptionStatus: string;
  rewardAmount: number;
  currency: string;
  rewardStatus: string;
  paymentDate: string | null;
};

export type UserReferralDashboardData = {
  programEnabled: boolean;
  withdrawalsEnabled: boolean;
  rewardPerReferral: number;
  minimumWithdrawal: number;
  currency: string;
  referralCode: string;
  referralLink: string;
  whatsAppShareUrl: string;
  stats: {
    totalReferrals: number;
    successfulSubscriptions: number;
    totalEarned: number;
    pendingRewards: number;
    reservedWithdrawals: number;
    totalWithdrawn: number;
    availableBalance: number;
  };
  history: UserReferralHistoryItem[];
  withdrawals: ReferralWithdrawalRow[];
};

export async function getUserReferralDashboard(
  userId: string,
  siteOrigin: string,
): Promise<UserReferralDashboardData> {
  await ensureReferralSchema();
  const [settings, codeRow] = await Promise.all([
    getReferralSettings(),
    getOrCreateUserReferralCode(userId),
  ]);

  const admin = await getAdminClient();
  const [referralsRes, rewardsRes, withdrawalsRes] = await Promise.all([
    admin
      .from("referrals")
      .select("*")
      .eq("referrer_user_id", userId)
      .order("created_at", { ascending: false })
      .limit(200),
    admin
      .from("referral_rewards")
      .select("*")
      .eq("referrer_user_id", userId)
      .order("created_at", { ascending: false })
      .limit(200),
    admin
      .from("referral_withdrawals")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(100),
  ]);

  const referrals = (referralsRes.data ?? []) as ReferralRow[];
  const rewards = (rewardsRes.data ?? []) as ReferralRewardRow[];
  const withdrawals = (withdrawalsRes.data ?? []) as ReferralWithdrawalRow[];

  const referredIds = Array.from(new Set(referrals.map((r) => r.referred_user_id)));
  const profilesById = new Map<string, { full_name?: string | null }>();
  if (referredIds.length > 0) {
    const { data: profs } = await admin
      .from("profiles")
      .select("id, full_name")
      .in("id", referredIds);
    for (const p of (profs ?? []) as Array<{ id: string; full_name?: string | null }>) {
      profilesById.set(p.id, { full_name: p.full_name ?? null });
    }
  }

  const rewardByReferredUser = new Map<string, ReferralRewardRow>();
  for (const rw of rewards) {
    if (!rewardByReferredUser.has(rw.referred_user_id)) {
      rewardByReferredUser.set(rw.referred_user_id, rw);
    }
  }

  const balances: ReferralBalanceSummary = computeReferralBalances(rewards, withdrawals);
  const successfulSubscriptions = referrals.filter((r) => r.subscription_status === "subscribed").length;

  const history: UserReferralHistoryItem[] = referrals.map((ref) => {
    const reward = rewardByReferredUser.get(ref.referred_user_id);
    const prof = profilesById.get(ref.referred_user_id);
    return {
      id: ref.id,
      referredUserLabel: maskReferredUserLabel(prof?.full_name, ref.referred_user_id),
      registrationDate: ref.registration_date || ref.created_at,
      subscriptionStatus: ref.subscription_status || "registered",
      rewardAmount: reward ? Number(reward.amount ?? 0) : 0,
      currency: reward?.currency || settings.currency || "UGX",
      rewardStatus: reward ? reward.status : "awaiting_subscription",
      paymentDate: reward ? reward.paid_at || reward.created_at : null,
    };
  });

  const referralLink = buildReferralLink(siteOrigin, codeRow.referral_code);

  return {
    programEnabled: settings.is_enabled,
    withdrawalsEnabled: settings.withdrawals_enabled,
    rewardPerReferral: settings.reward_amount,
    minimumWithdrawal: settings.minimum_withdrawal,
    currency: settings.currency || "UGX",
    referralCode: codeRow.referral_code,
    referralLink,
    whatsAppShareUrl: buildWhatsAppShareUrl(referralLink, settings.reward_amount),
    stats: {
      totalReferrals: referrals.length,
      successfulSubscriptions,
      totalEarned: balances.totalEarned,
      pendingRewards: balances.pendingRewards,
      reservedWithdrawals: balances.reservedWithdrawals,
      totalWithdrawn: balances.totalWithdrawn,
      availableBalance: balances.availableBalance,
    },
    history,
    withdrawals,
  };
}

/**
 * Safely creates a withdrawal request with per-user serialization lock so concurrent
 * requests cannot double-spend available referral earnings.
 */
export async function requestReferralWithdrawalServer(params: {
  userId: string;
  amount: number;
  paymentNetwork: string;
  phoneNumber: string;
}): Promise<{ withdrawal: ReferralWithdrawalRow; availableBalanceAfter: number }> {
  return withUserReferralLock(`withdraw:${params.userId}`, async () => {
    const ready = await ensureReferralSchema();
    if (!ready && !_tablesAvailable) {
      throw new Error("Referral withdrawals are temporarily unavailable until database setup is complete.");
    }

    const [settings, admin] = await Promise.all([getReferralSettings(), getAdminClient()]);
    const [rewardsRes, withdrawalsRes] = await Promise.all([
      admin
        .from("referral_rewards")
        .select("amount, status")
        .eq("referrer_user_id", params.userId),
      admin
        .from("referral_withdrawals")
        .select("id, amount, status")
        .eq("user_id", params.userId),
    ]);

    const rewards = (rewardsRes.data ?? []) as Array<Pick<ReferralRewardRow, "amount" | "status">>;
    const withdrawals = (withdrawalsRes.data ?? []) as Array<Pick<ReferralWithdrawalRow, "amount" | "status">>;

    const balances = computeReferralBalances(rewards, withdrawals);
    const hasActivePending = withdrawals.some(
      (w) => w.status === "pending" || w.status === "approved" || w.status === "processing",
    );

    const validation = validateWithdrawalRequest({
      settings,
      availableBalance: balances.availableBalance,
      hasActivePendingWithdrawal: hasActivePending,
      amount: params.amount,
      paymentNetwork: params.paymentNetwork,
      phoneNumber: params.phoneNumber,
    });

    if (!validation.ok) {
      throw new Error(validation.error);
    }

    // Primary path: atomic Postgres RPC with per-user advisory lock + balance verification
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: rpcRows, error: rpcErr } = await (admin as any).rpc(
        "request_referral_withdrawal_atomic",
        {
          p_user_id: params.userId,
          p_amount: validation.amount,
          p_payment_network: validation.network,
          p_phone_number: validation.phone,
        },
      );
      if (!rpcErr && Array.isArray(rpcRows) && rpcRows[0]?.id) {
        const rpcRow = rpcRows[0] as { id: string; available_balance_after: number };
        const created: ReferralWithdrawalRow = {
          id: rpcRow.id,
          user_id: params.userId,
          amount: validation.amount,
          payment_network: validation.network,
          phone_number: validation.phone,
          status: "pending",
          transaction_reference: null,
          admin_notes: null,
          created_at: new Date().toISOString(),
          processed_at: null,
        };
        return {
          withdrawal: created,
          availableBalanceAfter: Number(rpcRow.available_balance_after ?? 0),
        };
      }
      if (rpcErr && rpcErr.code && rpcErr.code !== "42883" && rpcErr.code !== "PGRST202") {
        throw new Error(rpcErr.message || "Could not submit withdrawal request");
      }
    } catch (rpcException) {
      const code = (rpcException as { code?: string } | null)?.code;
      if (code !== "42883" && code !== "PGRST202") {
        throw rpcException;
      }
    }

    const row: ReferralWithdrawalRow = {
      id: crypto.randomUUID(),
      user_id: params.userId,
      amount: validation.amount,
      payment_network: validation.network,
      phone_number: validation.phone,
      status: "pending",
      transaction_reference: null,
      admin_notes: null,
      created_at: new Date().toISOString(),
      processed_at: null,
    };

    const { error } = await admin.from("referral_withdrawals").insert(row);
    if (error) {
      if (error.code === "23505") {
        throw new Error("You already have an active withdrawal request pending review.");
      }
      throw new Error(error.message || "Could not submit withdrawal request");
    }

    return {
      withdrawal: row,
      availableBalanceAfter: Math.max(0, balances.availableBalance - validation.amount),
    };
  });
}

export type AdminReferralTransactionView = {
  id: string;
  referrerUserId: string;
  referrerName: string;
  referrerEmail: string;
  referralCode: string;
  referredUserId: string;
  referredName: string;
  referredEmail: string;
  subscriptionId: string;
  amount: number;
  currency: string;
  status: ReferralRewardStatus;
  notes: string | null;
  createdAt: string;
  paidAt: string | null;
};

export type AdminWithdrawalView = ReferralWithdrawalRow & {
  userName: string;
  userEmail: string;
};

export type AdminReferralsDashboardData = {
  tablesReady: boolean;
  setupSql: string;
  syncError: string | null;
  missingTables: string[];
  databaseUrlConfigured: boolean;
  settings: ReferralSettings;
  plans: Array<{ id: string; code: string; name: string; price_ugx: number }>;
  analytics: ReferralAnalytics;
  transactions: AdminReferralTransactionView[];
  withdrawals: AdminWithdrawalView[];
  auditLogs: Array<ReferralAuditLogRow & { actorEmail: string }>;
};

async function loadProfilesMapForUserIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  userIds: string[],
): Promise<Map<string, { full_name?: string | null; email?: string | null }>> {
  const uniqueIds = [...new Set(userIds.filter(Boolean))];
  const map = new Map<string, { full_name?: string | null; email?: string | null }>();
  if (uniqueIds.length === 0) return map;

  const CHUNK = 200;
  const chunks: string[][] = [];
  for (let i = 0; i < uniqueIds.length; i += CHUNK) {
    chunks.push(uniqueIds.slice(i, i + CHUNK));
  }
  const results = await Promise.all(
    chunks.map((ids) => admin.from("profiles").select("id, full_name, email").in("id", ids)),
  );
  for (const res of results) {
    for (const p of (res?.data ?? []) as Array<{
      id: string;
      full_name?: string | null;
      email?: string | null;
    }>) {
      map.set(p.id, { full_name: p.full_name ?? null, email: p.email ?? null });
    }
  }
  return map;
}

export async function getAdminReferralsDataServer(options?: {
  includeLists?: boolean;
}): Promise<AdminReferralsDashboardData> {
  const includeLists = options?.includeLists ?? false;
  const ready = await ensureReferralSchema();
  const admin = await getAdminClient();

  const { data: plansData } = await admin
    .from("subscription_plans")
    .select("id, code, name, price_ugx")
    .order("sort_order", { ascending: true });
  const plans = (plansData ?? []).map((p: Record<string, unknown>) => ({
    id: String(p["id"] ?? ""),
    code: String(p["code"] ?? ""),
    name: String(p["name"] ?? ""),
    price_ugx: Number(p["price_ugx"] ?? 0),
  }));

  if (!ready && !_tablesAvailable) {
    return {
      tablesReady: false,
      setupSql: REFERRAL_SETUP_SQL,
      syncError: _lastSyncError,
      missingTables: [..._missingTables],
      databaseUrlConfigured: getDatabaseUrl() !== null,
      settings: { ...DEFAULT_REFERRAL_SETTINGS },
      plans,
      analytics: {
        totalRegisteredReferrals: 0,
        totalSuccessfulReferrals: 0,
        conversionRatePercent: 0,
        totalRewardsIssuedUgx: 0,
        totalPendingRewardsUgx: 0,
        totalWithdrawalsPaidUgx: 0,
        totalWithdrawalsPendingUgx: 0,
        topReferrers: [],
      },
      transactions: [],
      withdrawals: [],
      auditLogs: [],
    };
  }

  const [settings, codesRes, referralsRes, rewardsRes, withdrawalsRes, auditRes] =
    await Promise.all([
      getReferralSettings(),
      admin.from("referral_codes").select("user_id, referral_code").limit(2000),
      admin
        .from("referrals")
        .select("id, referrer_user_id, referred_user_id, subscription_status")
        .order("created_at", { ascending: false })
        .limit(2000),
      admin
        .from("referral_rewards")
        .select(
          includeLists
            ? "id, referrer_user_id, referred_user_id, subscription_id, amount, currency, status, notes, created_at, paid_at"
            : "id, referrer_user_id, referred_user_id, amount, status",
        )
        .order("created_at", { ascending: false })
        .limit(2000),
      admin
        .from("referral_withdrawals")
        .select(
          includeLists
            ? "id, user_id, amount, payment_network, phone_number, status, transaction_reference, admin_notes, created_at, processed_at"
            : "id, user_id, amount, status",
        )
        .order("created_at", { ascending: false })
        .limit(1000),
      admin.from("referral_audit_logs").select("*").order("created_at", { ascending: false }).limit(60),
    ]);

  const codes = (codesRes.data ?? []) as ReferralCodeRow[];
  const referrals = (referralsRes.data ?? []) as ReferralRow[];
  const rewards = (rewardsRes.data ?? []) as ReferralRewardRow[];
  const withdrawals = (withdrawalsRes.data ?? []) as ReferralWithdrawalRow[];
  const auditLogsRaw = (auditRes.data ?? []) as ReferralAuditLogRow[];

  const codeByUserId = new Map(codes.map((c) => [c.user_id, c.referral_code]));

  // First pass computes analytics + identifies the exact top referrer user IDs
  const prelimAnalytics = computeReferralAnalytics({
    referrals,
    rewards,
    withdrawals,
    codes,
    profilesById: new Map(),
  });

  // Collect ONLY the user IDs actually needed instead of scanning 5,000 unrelated profiles
  const neededUserIds: string[] = [];
  for (const top of prelimAnalytics.topReferrers) neededUserIds.push(top.userId);
  for (const log of auditLogsRaw) neededUserIds.push(log.actor_user_id);
  if (includeLists) {
    for (const rw of rewards) {
      neededUserIds.push(rw.referrer_user_id, rw.referred_user_id);
    }
    for (const w of withdrawals) neededUserIds.push(w.user_id);
  }

  const profilesById = await loadProfilesMapForUserIds(admin, neededUserIds);

  const analytics: ReferralAnalytics = {
    ...prelimAnalytics,
    topReferrers: prelimAnalytics.topReferrers.map((t) => {
      const prof = profilesById.get(t.userId);
      return {
        ...t,
        name: prof?.full_name?.trim() || t.name,
        email: prof?.email?.trim() || t.email,
      };
    }),
  };

  const transactions: AdminReferralTransactionView[] = includeLists
    ? rewards.map((rw) => {
        const referrer = profilesById.get(rw.referrer_user_id);
        const referred = profilesById.get(rw.referred_user_id);
        return {
          id: rw.id,
          referrerUserId: rw.referrer_user_id,
          referrerName: referrer?.full_name?.trim() || "Movie Room User",
          referrerEmail: referrer?.email?.trim() || "",
          referralCode: codeByUserId.get(rw.referrer_user_id) ?? "",
          referredUserId: rw.referred_user_id,
          referredName: referred?.full_name?.trim() || "Movie Room User",
          referredEmail: referred?.email?.trim() || "",
          subscriptionId: rw.subscription_id,
          amount: Number(rw.amount ?? 0),
          currency: rw.currency || "UGX",
          status: rw.status,
          notes: rw.notes ?? null,
          createdAt: rw.created_at,
          paidAt: rw.paid_at,
        };
      })
    : [];

  const withdrawalsView: AdminWithdrawalView[] = includeLists
    ? withdrawals.map((w) => {
        const prof = profilesById.get(w.user_id);
        return {
          ...w,
          payment_network: (w.payment_network || "MTN") as MobileMoneyNetwork,
          userName: prof?.full_name?.trim() || "Movie Room User",
          userEmail: prof?.email?.trim() || "",
        };
      })
    : [];

  const auditLogs = auditLogsRaw.map((log) => ({
    ...log,
    actorEmail: profilesById.get(log.actor_user_id)?.email?.trim() || log.actor_user_id.slice(0, 8),
  }));

  return {
    tablesReady: true,
    setupSql: REFERRAL_SETUP_SQL,
    syncError: null,
    missingTables: [],
    databaseUrlConfigured: getDatabaseUrl() !== null,
    settings,
    plans,
    analytics,
    transactions,
    withdrawals: withdrawalsView,
    auditLogs,
  };
}

export type PaginatedReferralTransactionsResult = {
  items: AdminReferralTransactionView[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
};

export async function getAdminReferralTransactionsServer(params?: {
  page?: number | undefined;
  pageSize?: number | undefined;
  status?: "all" | ReferralRewardStatus | undefined;
  search?: string | undefined;
  fromDate?: string | undefined;
}): Promise<PaginatedReferralTransactionsResult> {
  const { buildPaginatedResult, normalizePagination, sanitizePostgrestSearch } =
    await import("./admin-pagination");
  const { page, pageSize, from, to } = normalizePagination(params?.page, params?.pageSize, {
    defaultPageSize: 25,
    maxPageSize: 100,
  });

  const ready = await ensureReferralSchema();
  if (!ready && !_tablesAvailable) {
    return buildPaginatedResult([], 0, page, pageSize);
  }

  const admin = await getAdminClient();
  const statusFilter = params?.status ?? "all";
  const search = sanitizePostgrestSearch(params?.search);
  const fromDate = (params?.fromDate ?? "").trim();

  let matchedUserIds: string[] | null = null;
  if (search) {
    const pat = `%${search}%`;
    const [profRes, codeRes] = await Promise.all([
      admin
        .from("profiles")
        .select("id")
        .or(`full_name.ilike.${pat},email.ilike.${pat}`)
        .limit(400),
      admin.from("referral_codes").select("user_id").ilike("referral_code", pat).limit(200),
    ]);
    const idSet = new Set<string>();
    for (const p of (profRes?.data ?? []) as Array<{ id: string }>) idSet.add(p.id);
    for (const c of (codeRes?.data ?? []) as Array<{ user_id: string }>) idSet.add(c.user_id);
    matchedUserIds = [...idSet];
    if (matchedUserIds.length === 0) {
      return buildPaginatedResult([], 0, page, pageSize);
    }
  }

  let query = admin
    .from("referral_rewards")
    .select(
      "id, referrer_user_id, referred_user_id, subscription_id, amount, currency, status, notes, created_at, paid_at",
      { count: "exact" },
    )
    .order("created_at", { ascending: false });

  if (statusFilter !== "all") {
    query = query.eq("status", statusFilter);
  }
  if (fromDate && /^\d{4}-\d{2}-\d{2}/.test(fromDate)) {
    query = query.gte("created_at", `${fromDate.slice(0, 10)}T00:00:00.000Z`);
  }
  if (matchedUserIds) {
    const inList = matchedUserIds.slice(0, 200).join(",");
    query = query.or(`referrer_user_id.in.(${inList}),referred_user_id.in.(${inList})`);
  }

  const { data: rowsRaw, count, error } = await query.range(from, to);
  if (error) throw new Error(error.message || "Failed to load referral transactions");

  const rows = (rowsRaw ?? []) as ReferralRewardRow[];
  const userIds: string[] = [];
  const referrerIds = new Set<string>();
  for (const rw of rows) {
    userIds.push(rw.referrer_user_id, rw.referred_user_id);
    referrerIds.add(rw.referrer_user_id);
  }

  const [profilesById, codesRes] = await Promise.all([
    loadProfilesMapForUserIds(admin, userIds),
    referrerIds.size > 0
      ? admin
          .from("referral_codes")
          .select("user_id, referral_code")
          .in("user_id", [...referrerIds])
      : Promise.resolve({ data: [] }),
  ]);

  const codeByUserId = new Map<string, string>();
  for (const c of (codesRes?.data ?? []) as Array<{ user_id: string; referral_code: string }>) {
    codeByUserId.set(c.user_id, c.referral_code);
  }

  const items: AdminReferralTransactionView[] = rows.map((rw) => {
    const referrer = profilesById.get(rw.referrer_user_id);
    const referred = profilesById.get(rw.referred_user_id);
    return {
      id: rw.id,
      referrerUserId: rw.referrer_user_id,
      referrerName: referrer?.full_name?.trim() || "Movie Room User",
      referrerEmail: referrer?.email?.trim() || "",
      referralCode: codeByUserId.get(rw.referrer_user_id) ?? "",
      referredUserId: rw.referred_user_id,
      referredName: referred?.full_name?.trim() || "Movie Room User",
      referredEmail: referred?.email?.trim() || "",
      subscriptionId: rw.subscription_id,
      amount: Number(rw.amount ?? 0),
      currency: rw.currency || "UGX",
      status: rw.status,
      notes: rw.notes ?? null,
      createdAt: rw.created_at,
      paidAt: rw.paid_at,
    };
  });

  return buildPaginatedResult(items, count ?? items.length, page, pageSize);
}

export type PaginatedReferralWithdrawalsResult = {
  items: AdminWithdrawalView[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
};

export async function getAdminReferralWithdrawalsServer(params?: {
  page?: number | undefined;
  pageSize?: number | undefined;
  status?: "all" | ReferralWithdrawalStatus | undefined;
  search?: string | undefined;
}): Promise<PaginatedReferralWithdrawalsResult> {
  const { buildPaginatedResult, normalizePagination, sanitizePostgrestSearch } =
    await import("./admin-pagination");
  const { page, pageSize, from, to } = normalizePagination(params?.page, params?.pageSize, {
    defaultPageSize: 25,
    maxPageSize: 100,
  });

  const ready = await ensureReferralSchema();
  if (!ready && !_tablesAvailable) {
    return buildPaginatedResult([], 0, page, pageSize);
  }

  const admin = await getAdminClient();
  const statusFilter = params?.status ?? "all";
  const search = sanitizePostgrestSearch(params?.search);

  let query = admin
    .from("referral_withdrawals")
    .select(
      "id, user_id, amount, payment_network, phone_number, status, transaction_reference, admin_notes, created_at, processed_at",
      { count: "exact" },
    )
    .order("created_at", { ascending: false });

  if (statusFilter !== "all") {
    query = query.eq("status", statusFilter);
  }
  if (search) {
    const pat = `%${search}%`;
    const { data: matchedProfiles } = await admin
      .from("profiles")
      .select("id")
      .or(`full_name.ilike.${pat},email.ilike.${pat}`)
      .limit(300);
    const userIds = (matchedProfiles ?? []).map((p: { id: string }) => p.id);
    if (userIds.length > 0) {
      query = query.or(
        `phone_number.ilike.${pat},transaction_reference.ilike.${pat},user_id.in.(${userIds.slice(0, 200).join(",")})`,
      );
    } else {
      query = query.or(`phone_number.ilike.${pat},transaction_reference.ilike.${pat}`);
    }
  }

  const { data: rowsRaw, count, error } = await query.range(from, to);
  if (error) throw new Error(error.message || "Failed to load referral withdrawals");

  const rows = (rowsRaw ?? []) as ReferralWithdrawalRow[];
  const profilesById = await loadProfilesMapForUserIds(
    admin,
    rows.map((w) => w.user_id),
  );

  const items: AdminWithdrawalView[] = rows.map((w) => {
    const prof = profilesById.get(w.user_id);
    return {
      ...w,
      payment_network: (w.payment_network || "MTN") as MobileMoneyNetwork,
      userName: prof?.full_name?.trim() || "Movie Room User",
      userEmail: prof?.email?.trim() || "",
    };
  });

  return buildPaginatedResult(items, count ?? items.length, page, pageSize);
}

export async function adminUpdateReferralRewardServer(params: {
  adminUserId: string;
  rewardId: string;
  action: "approve" | "reject" | "reverse";
  reason?: string | undefined;
}): Promise<ReferralRewardRow> {
  await ensureReferralSchema();
  const admin = await getAdminClient();

  const { data: existing, error } = await admin
    .from("referral_rewards")
    .select("*")
    .eq("id", params.rewardId)
    .maybeSingle();

  if (error || !existing) {
    throw new Error("Referral reward transaction not found.");
  }

  const nextStatus: ReferralRewardStatus =
    params.action === "approve"
      ? "approved"
      : params.action === "reject"
        ? "rejected"
        : "reversed";

  if (params.action === "reverse" && !(params.reason ?? "").trim()) {
    throw new Error("Please provide a reason for reversing this reward.");
  }

  const nowIso = new Date().toISOString();
  const updatePayload = {
    status: nextStatus,
    notes: (params.reason ?? "").trim() || existing.notes || null,
    paid_at: nextStatus === "approved" ? existing.paid_at || nowIso : null,
  };

  const { error: updErr } = await admin
    .from("referral_rewards")
    .update(updatePayload)
    .eq("id", params.rewardId);

  if (updErr) throw new Error(updErr.message || "Could not update reward status");

  await writeReferralAuditLog({
    actorUserId: params.adminUserId,
    action: `reward_${params.action}`,
    targetType: "referral_reward",
    targetId: params.rewardId,
    details: {
      previous_status: existing.status,
      new_status: nextStatus,
      amount: existing.amount,
      referrer_user_id: existing.referrer_user_id,
      reason: (params.reason ?? "").trim() || null,
    },
  });

  return { ...(existing as ReferralRewardRow), ...updatePayload };
}

export async function adminUpdateWithdrawalServer(params: {
  adminUserId: string;
  withdrawalId: string;
  status: Exclude<ReferralWithdrawalStatus, "pending">;
  transactionReference?: string | undefined;
  adminNotes?: string | undefined;
}): Promise<ReferralWithdrawalRow> {
  await ensureReferralSchema();
  const admin = await getAdminClient();

  const { data: existing, error } = await admin
    .from("referral_withdrawals")
    .select("*")
    .eq("id", params.withdrawalId)
    .maybeSingle();

  if (error || !existing) {
    throw new Error("Withdrawal request not found.");
  }

  if (existing.status === "paid" || existing.status === "rejected") {
    throw new Error(`Withdrawal is already finalized as ${existing.status}.`);
  }

  const ref = (params.transactionReference ?? "").trim();
  const notes = (params.adminNotes ?? "").trim();

  if (params.status === "paid" && !ref) {
    throw new Error("Enter the Mobile Money transaction reference before marking as Paid.");
  }
  if (params.status === "rejected" && !notes) {
    throw new Error("Enter a rejection reason so the user knows why it was declined.");
  }

  // Re-verify the user still has enough confirmed reward balance (excluding this withdrawal itself)
  // before approving or paying out, preventing overdraft if rewards were revoked or duplicated.
  if (params.status === "paid" || params.status === "approved" || params.status === "processing") {
    const [rewardsRes, withdrawalsRes] = await Promise.all([
      admin
        .from("referral_rewards")
        .select("amount, status")
        .eq("referrer_user_id", existing.user_id),
      admin
        .from("referral_withdrawals")
        .select("id, amount, status")
        .eq("user_id", existing.user_id),
    ]);
    const otherWithdrawals = ((withdrawalsRes.data ?? []) as Array<
      Pick<ReferralWithdrawalRow, "id" | "amount" | "status">
    >).filter((w) => w.id !== params.withdrawalId);
    const rewards = (rewardsRes.data ?? []) as Array<Pick<ReferralRewardRow, "amount" | "status">>;
    const currentBalances = computeReferralBalances(rewards, otherWithdrawals);
    if (existing.amount > currentBalances.availableBalance) {
      throw new Error(
        `Insufficient available balance (UGX ${currentBalances.availableBalance.toLocaleString("en-US")} available, withdrawal is UGX ${existing.amount.toLocaleString("en-US")}).`,
      );
    }
  }

  const nowIso = new Date().toISOString();
  const updatePayload = {
    status: params.status,
    transaction_reference: ref || existing.transaction_reference || null,
    admin_notes: notes || existing.admin_notes || null,
    processed_at: params.status === "paid" || params.status === "rejected" ? nowIso : existing.processed_at,
  };

  const { error: updErr } = await admin
    .from("referral_withdrawals")
    .update(updatePayload)
    .eq("id", params.withdrawalId)
    .eq("status", existing.status);

  if (updErr) throw new Error(updErr.message || "Could not update withdrawal");

  await writeReferralAuditLog({
    actorUserId: params.adminUserId,
    action: `withdrawal_${params.status}`,
    targetType: "referral_withdrawal",
    targetId: params.withdrawalId,
    details: {
      user_id: existing.user_id,
      amount: existing.amount,
      payment_network: existing.payment_network,
      previous_status: existing.status,
      new_status: params.status,
      transaction_reference: updatePayload.transaction_reference,
      admin_notes: updatePayload.admin_notes,
    },
  });

  return { ...(existing as ReferralWithdrawalRow), ...updatePayload };
}
