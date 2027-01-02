-- Restrict authenticated profile updates to safe columns only (Item #1)
REVOKE UPDATE ON TABLE public.profiles FROM anon, authenticated;
GRANT UPDATE (full_name, phone, avatar_url, updated_at) ON TABLE public.profiles TO authenticated;

-- Normalize existing and future profiles.email values to trimmed lowercase
CREATE OR REPLACE FUNCTION public.normalize_profile_email()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.email IS NOT NULL THEN
    NEW.email := lower(btrim(NEW.email));
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.profiles') IS NOT NULL THEN
    UPDATE public.profiles
    SET email = lower(btrim(email))
    WHERE email IS NOT NULL
      AND email <> lower(btrim(email));

    DROP TRIGGER IF EXISTS profiles_normalize_email ON public.profiles;
    CREATE TRIGGER profiles_normalize_email
      BEFORE INSERT OR UPDATE OF email ON public.profiles
      FOR EACH ROW EXECUTE FUNCTION public.normalize_profile_email();
  END IF;
END $$;

-- Normalize phone numbers identically to normaliseUgPhone() in src/lib/subscription-rules.ts
CREATE OR REPLACE FUNCTION public.normalize_profile_phone(raw_input text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  digits text;
  local_part text;
BEGIN
  IF raw_input IS NULL OR btrim(raw_input) = '' THEN
    RETURN NULL;
  END IF;
  digits := regexp_replace(raw_input, '[^\d]', '', 'g');
  IF digits = '' THEN
    RETURN NULL;
  END IF;
  IF digits LIKE '256%' THEN
    local_part := substring(digits FROM 4);
  ELSIF digits LIKE '0%' THEN
    local_part := substring(digits FROM 2);
  ELSE
    local_part := digits;
  END IF;
  IF local_part LIKE '0%' AND length(local_part) = 10 THEN
    local_part := substring(local_part FROM 2);
  END IF;
  IF local_part ~ '^7\d{8}$' THEN
    RETURN '+256' || local_part;
  END IF;
  RETURN btrim(raw_input);
END;
$$;

-- Enforce first-subscription-only referral reward rule at DB level (Item #4)
DO $$
BEGIN
  IF to_regclass('public.referral_rewards') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'referral_rewards'
        AND indexname = 'idx_referral_rewards_one_active_per_referred_user'
    ) THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.referral_rewards
        WHERE status NOT IN ('rejected', 'reversed')
        GROUP BY referred_user_id
        HAVING count(*) > 1
      ) THEN
        CREATE UNIQUE INDEX idx_referral_rewards_one_active_per_referred_user
          ON public.referral_rewards (referred_user_id)
          WHERE status NOT IN ('rejected', 'reversed');
      ELSE
        RAISE NOTICE 'Skipped idx_referral_rewards_one_active_per_referred_user because duplicate active referral rewards already exist; existing rows were left unchanged.';
      END IF;
    END IF;
  END IF;
END $$;

-- Enforce unique normalized non-empty phone numbers on profiles when no duplicates exist (Item #5)
DO $$
BEGIN
  IF to_regclass('public.profiles') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'profiles'
        AND indexname = 'idx_profiles_unique_nonempty_phone'
    ) THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE public.normalize_profile_phone(phone) IS NOT NULL
        GROUP BY public.normalize_profile_phone(phone)
        HAVING count(*) > 1
      ) THEN
        CREATE UNIQUE INDEX idx_profiles_unique_nonempty_phone
          ON public.profiles (public.normalize_profile_phone(phone))
          WHERE public.normalize_profile_phone(phone) IS NOT NULL;
      ELSE
        RAISE NOTICE 'Skipped idx_profiles_unique_nonempty_phone because duplicate normalized phone numbers already exist; existing rows were left unchanged.';
      END IF;
    END IF;
  END IF;
END $$;
