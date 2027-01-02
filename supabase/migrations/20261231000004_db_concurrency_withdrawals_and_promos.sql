-- Database-level concurrency guards for referral withdrawals and promo code redemption counts.
-- Replaces reliance on per-instance in-memory Map locks across serverless workers.

-- 1. Strictly one active withdrawal (pending / approved / processing) per user
DO $$
BEGIN
  IF to_regclass('public.referral_withdrawals') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'referral_withdrawals'
        AND indexname = 'idx_referral_withdrawals_one_active_per_user'
    ) THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.referral_withdrawals
        WHERE status IN ('pending', 'approved', 'processing')
        GROUP BY user_id
        HAVING count(*) > 1
      ) THEN
        CREATE UNIQUE INDEX idx_referral_withdrawals_one_active_per_user
          ON public.referral_withdrawals (user_id)
          WHERE status IN ('pending', 'approved', 'processing');
      ELSE
        RAISE NOTICE 'Skipped idx_referral_withdrawals_one_active_per_user because duplicate active withdrawals already exist; resolve them and re-run.';
      END IF;
    END IF;
  END IF;
END $$;

-- 2. Atomic referral withdrawal request with per-user advisory lock and balance check
CREATE OR REPLACE FUNCTION public.request_referral_withdrawal_atomic(
  p_user_id uuid,
  p_amount numeric,
  p_payment_network text,
  p_phone_number text
) RETURNS TABLE (
  id uuid,
  available_balance_after numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_earned numeric := 0;
  v_committed numeric := 0;
  v_available numeric := 0;
  v_has_active boolean := false;
  v_new_id uuid := gen_random_uuid();
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be greater than zero';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('ref_withdraw:' || p_user_id::text, 0));

  SELECT EXISTS (
    SELECT 1 FROM public.referral_withdrawals w
    WHERE w.user_id = p_user_id
      AND w.status IN ('pending', 'approved', 'processing')
  ) INTO v_has_active;

  IF v_has_active THEN
    RAISE EXCEPTION 'You already have an active withdrawal request pending review.';
  END IF;

  SELECT COALESCE(SUM(r.amount), 0)
    INTO v_earned
  FROM public.referral_rewards r
  WHERE r.referrer_user_id = p_user_id
    AND r.status IN ('available', 'paid');

  SELECT COALESCE(SUM(w.amount), 0)
    INTO v_committed
  FROM public.referral_withdrawals w
  WHERE w.user_id = p_user_id
    AND w.status IN ('pending', 'approved', 'processing', 'paid');

  v_available := GREATEST(0, v_earned - v_committed);
  IF p_amount > v_available THEN
    RAISE EXCEPTION 'Insufficient available referral balance.';
  END IF;

  INSERT INTO public.referral_withdrawals (
    id, user_id, amount, payment_network, phone_number, status, created_at
  ) VALUES (
    v_new_id, p_user_id, p_amount, p_payment_network, p_phone_number, 'pending', now()
  );

  RETURN QUERY SELECT v_new_id, GREATEST(0, v_available - p_amount);
END;
$$;

REVOKE ALL ON FUNCTION public.request_referral_withdrawal_atomic(uuid, numeric, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_referral_withdrawal_atomic(uuid, numeric, text, text) TO service_role;

-- 3. Atomic promo redemption_count increment enforcing max_redemptions in SQL
CREATE OR REPLACE FUNCTION public.increment_promo_redemption_count(
  p_promo_code_id uuid,
  p_now timestamptz DEFAULT now()
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_new_count integer;
BEGIN
  UPDATE public.promo_codes
  SET redemption_count = redemption_count + 1,
      updated_at = COALESCE(p_now, now())
  WHERE id = p_promo_code_id
    AND deleted_at IS NULL
    AND is_active = true
    AND (max_redemptions IS NULL OR redemption_count < max_redemptions)
  RETURNING redemption_count INTO v_new_count;

  RETURN v_new_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.decrement_promo_redemption_count(
  p_promo_code_id uuid,
  p_now timestamptz DEFAULT now()
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_new_count integer;
BEGIN
  UPDATE public.promo_codes
  SET redemption_count = GREATEST(0, redemption_count - 1),
      updated_at = COALESCE(p_now, now())
  WHERE id = p_promo_code_id
  RETURNING redemption_count INTO v_new_count;

  RETURN v_new_count;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_promo_redemption_count(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.decrement_promo_redemption_count(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_promo_redemption_count(uuid, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.decrement_promo_redemption_count(uuid, timestamptz) TO service_role;
