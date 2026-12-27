-- Admin-customizable WhatsApp welcome message settings (powered by Reawap API v1).
-- Fixes missing table errors when admins save or customize the signup welcome message.

CREATE TABLE IF NOT EXISTS public.whatsapp_welcome_settings (
  id text PRIMARY KEY DEFAULT 'global' CHECK (id = 'global'),
  enabled boolean NOT NULL DEFAULT true,
  welcome_message text NOT NULL DEFAULT 'Welcome to MovieStream! Do you need any help?',
  api_base_url text NOT NULL DEFAULT 'https://reawap.com/api/v1',
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL
);

INSERT INTO public.whatsapp_welcome_settings (id, enabled, welcome_message, api_base_url)
VALUES ('global', true, 'Welcome to MovieStream! Do you need any help?', 'https://reawap.com/api/v1')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.whatsapp_welcome_settings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.whatsapp_welcome_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.whatsapp_welcome_settings TO authenticated;
GRANT ALL ON TABLE public.whatsapp_welcome_settings TO service_role;

DROP POLICY IF EXISTS "Admins manage whatsapp welcome settings" ON public.whatsapp_welcome_settings;
CREATE POLICY "Admins manage whatsapp welcome settings"
  ON public.whatsapp_welcome_settings
  FOR ALL
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role))
  WITH CHECK (public.has_role(auth.uid(), 'admin'::public.app_role));

NOTIFY pgrst, 'reload schema';
