-- Cross-instance database lease lock for catalog sync jobs (Item #28).
CREATE TABLE IF NOT EXISTS public.sync_locks (
  lock_name text PRIMARY KEY,
  owner_token text NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

ALTER TABLE public.sync_locks ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.sync_locks FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sync_locks TO service_role;

CREATE OR REPLACE FUNCTION public.acquire_sync_lock(
  p_lock_name text,
  p_owner_token text,
  p_ttl_seconds int DEFAULT 600
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_expires timestamptz := v_now + make_interval(secs => GREATEST(30, LEAST(3600, COALESCE(p_ttl_seconds, 600))));
  v_owner text;
BEGIN
  INSERT INTO public.sync_locks (lock_name, owner_token, acquired_at, expires_at)
  VALUES (p_lock_name, p_owner_token, v_now, v_expires)
  ON CONFLICT (lock_name) DO UPDATE
    SET owner_token = EXCLUDED.owner_token,
        acquired_at = v_now,
        expires_at = EXCLUDED.expires_at
    WHERE public.sync_locks.expires_at <= v_now
       OR public.sync_locks.owner_token = EXCLUDED.owner_token
  RETURNING owner_token INTO v_owner;

  RETURN v_owner = p_owner_token;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_sync_lock(
  p_lock_name text,
  p_owner_token text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted int;
BEGIN
  DELETE FROM public.sync_locks
  WHERE lock_name = p_lock_name
    AND owner_token = p_owner_token;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.acquire_sync_lock(text, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_sync_lock(text, text, int) TO service_role;
REVOKE ALL ON FUNCTION public.release_sync_lock(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_sync_lock(text, text) TO service_role;
