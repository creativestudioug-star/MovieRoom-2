-- Atomic per-user subscription stacking using a Postgres transaction advisory lock.
-- Counts both paid subscriptions (payment_id IS NOT NULL) and admin manual grants
-- (non-promotional rows with payment_id IS NULL), while excluding promo-code rows.

CREATE OR REPLACE FUNCTION public.activate_subscription_for_user(
  p_user_id uuid,
  p_plan_id uuid,
  p_payment_id uuid,
  p_plan_name text,
  p_price_ugx int,
  p_duration_days int
) RETURNS TABLE (
  subscription_id uuid,
  created boolean,
  starts_at timestamptz,
  expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_id uuid;
  v_existing_starts timestamptz;
  v_existing_expires timestamptz;
  v_latest_expiry timestamptz;
  v_starts timestamptz;
  v_expires timestamptz;
  v_now timestamptz := now();
  v_days int := GREATEST(1, COALESCE(p_duration_days, 30));
BEGIN
  -- Serialize concurrent subscription inserts for this user across all server instances
  PERFORM pg_advisory_xact_lock(hashtextextended('sub_stack:' || p_user_id::text, 0));

  -- Idempotency check for paid settlements inside the lock
  IF p_payment_id IS NOT NULL THEN
    SELECT s.id, s.starts_at, s.expires_at
      INTO v_existing_id, v_existing_starts, v_existing_expires
    FROM public.subscriptions s
    WHERE s.payment_id = p_payment_id
    LIMIT 1;

    IF v_existing_id IS NOT NULL THEN
      RETURN QUERY SELECT v_existing_id, false, v_existing_starts, v_existing_expires;
      RETURN;
    END IF;
  END IF;

  -- Stack onto latest active paid subscription OR admin manual grant (exclude promotional rows)
  SELECT max(s.expires_at)
    INTO v_latest_expiry
  FROM public.subscriptions s
  WHERE s.user_id = p_user_id
    AND COALESCE(s.subscription_status, 'active') NOT IN ('revoked', 'expired')
    AND (
      s.payment_id IS NOT NULL
      OR (
        COALESCE(s.subscription_type, '') <> 'promotional'
        AND s.promo_code_id IS NULL
        AND COALESCE(s.payment_reference, '') NOT LIKE 'PROMO:%'
      )
    );

  IF v_latest_expiry IS NOT NULL AND v_latest_expiry > v_now THEN
    v_starts := v_latest_expiry;
  ELSE
    v_starts := v_now;
  END IF;

  v_expires := v_starts + (v_days || ' days')::interval;

  INSERT INTO public.subscriptions (
    user_id,
    plan_id,
    payment_id,
    plan_name,
    price_ugx,
    duration_days,
    starts_at,
    expires_at
  ) VALUES (
    p_user_id,
    p_plan_id,
    p_payment_id,
    COALESCE(p_plan_name, ''),
    p_price_ugx,
    v_days,
    v_starts,
    v_expires
  )
  RETURNING id INTO v_existing_id;

  RETURN QUERY SELECT v_existing_id, true, v_starts, v_expires;
END;
$$;

REVOKE ALL ON FUNCTION public.activate_subscription_for_user(uuid, uuid, uuid, text, int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_subscription_for_user(uuid, uuid, uuid, text, int, int) TO service_role;
