-- Allow reserving single-use subscription_discount promo redemptions while a payment is pending.
-- Prevents concurrent checkouts from reusing the same discount code before payment settles.

DO $$
BEGIN
  IF to_regclass('public.promo_code_redemptions') IS NOT NULL THEN
    ALTER TABLE public.promo_code_redemptions
      ADD COLUMN IF NOT EXISTS reserved_payment_id uuid NULL;

    ALTER TABLE public.promo_code_redemptions
      DROP CONSTRAINT IF EXISTS promo_code_redemptions_redemption_status_check;

    ALTER TABLE public.promo_code_redemptions
      ADD CONSTRAINT promo_code_redemptions_redemption_status_check
      CHECK (redemption_status IN ('active', 'reserved', 'expired', 'revoked', 'applied'));

    CREATE INDEX IF NOT EXISTS idx_promo_redemptions_reserved_payment
      ON public.promo_code_redemptions (reserved_payment_id)
      WHERE reserved_payment_id IS NOT NULL;
  END IF;
END $$;
