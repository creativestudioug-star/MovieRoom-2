-- Restrict authenticated profile updates to safe columns only (Item #1)
REVOKE UPDATE ON TABLE public.profiles FROM anon, authenticated;
GRANT UPDATE (full_name, phone, avatar_url, updated_at) ON TABLE public.profiles TO authenticated;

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
      END IF;
    END IF;
  END IF;
END $$;

-- Enforce unique non-empty phone numbers on profiles when no duplicates exist (Item #5)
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
        WHERE phone IS NOT NULL AND btrim(phone) <> ''
        GROUP BY btrim(phone)
        HAVING count(*) > 1
      ) THEN
        CREATE UNIQUE INDEX idx_profiles_unique_nonempty_phone
          ON public.profiles (btrim(phone))
          WHERE phone IS NOT NULL AND btrim(phone) <> '';
      END IF;
    END IF;
  END IF;
END $$;
