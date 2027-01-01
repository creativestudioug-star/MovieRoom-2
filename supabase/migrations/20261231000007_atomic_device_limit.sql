-- Atomic per-user device registration with transaction-level advisory lock (Item #8).
CREATE OR REPLACE FUNCTION public.register_user_device_atomic(
  p_id uuid,
  p_user_id uuid,
  p_device_id_hash text,
  p_device_name text,
  p_device_type text,
  p_platform text,
  p_user_agent text,
  p_ip_hint text,
  p_max_devices int
) RETURNS TABLE (
  outcome text,
  device_id uuid,
  active_count int,
  blocked_until timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_existing public.user_devices%ROWTYPE;
  v_active_count int := 0;
  v_limit int := GREATEST(1, COALESCE(p_max_devices, 2));
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('device_reg:' || p_user_id::text, 0));

  SELECT * INTO v_existing
  FROM public.user_devices d
  WHERE d.user_id = p_user_id
    AND d.device_id_hash = p_device_id_hash
  LIMIT 1;

  SELECT count(*)::int INTO v_active_count
  FROM public.user_devices d
  WHERE d.user_id = p_user_id
    AND d.status = 'active';

  IF FOUND AND v_existing.id IS NOT NULL THEN
    IF v_existing.status = 'blocked' AND (v_existing.blocked_until IS NULL OR v_existing.blocked_until > v_now) THEN
      RETURN QUERY SELECT 'blocked'::text, v_existing.id, v_active_count, v_existing.blocked_until;
      RETURN;
    END IF;

    IF v_existing.status = 'active' THEN
      UPDATE public.user_devices
      SET device_name = COALESCE(p_device_name, device_name),
          device_type = COALESCE(p_device_type, device_type),
          platform = COALESCE(p_platform, platform),
          user_agent = COALESCE(p_user_agent, user_agent),
          ip_hint = COALESCE(p_ip_hint, ip_hint),
          last_active_at = v_now
      WHERE id = v_existing.id;
      RETURN QUERY SELECT 'updated'::text, v_existing.id, v_active_count, NULL::timestamptz;
      RETURN;
    END IF;

    IF v_active_count >= v_limit THEN
      RETURN QUERY SELECT 'limit_reached'::text, v_existing.id, v_active_count, NULL::timestamptz;
      RETURN;
    END IF;

    UPDATE public.user_devices
    SET device_name = COALESCE(p_device_name, device_name),
        device_type = COALESCE(p_device_type, device_type),
        platform = COALESCE(p_platform, platform),
        user_agent = COALESCE(p_user_agent, user_agent),
        ip_hint = COALESCE(p_ip_hint, ip_hint),
        status = 'active',
        blocked_until = NULL,
        block_reason = NULL,
        revoked_at = NULL,
        last_active_at = v_now
    WHERE id = v_existing.id;

    RETURN QUERY SELECT 'reactivated'::text, v_existing.id, v_active_count + 1, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_active_count >= v_limit THEN
    RETURN QUERY SELECT 'limit_reached'::text, NULL::uuid, v_active_count, NULL::timestamptz;
    RETURN;
  END IF;

  INSERT INTO public.user_devices (
    id, user_id, device_id_hash, device_name, device_type, platform,
    user_agent, ip_hint, status, registered_at, last_active_at
  ) VALUES (
    p_id, p_user_id, p_device_id_hash, p_device_name, p_device_type, p_platform,
    p_user_agent, p_ip_hint, 'active', v_now, v_now
  );

  RETURN QUERY SELECT 'registered'::text, p_id, v_active_count + 1, NULL::timestamptz;
END;
$$;

REVOKE ALL ON FUNCTION public.register_user_device_atomic(uuid, uuid, text, text, text, text, text, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_user_device_atomic(uuid, uuid, text, text, text, text, text, text, int) TO service_role;
