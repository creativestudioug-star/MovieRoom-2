-- Drop all database tables, columns, and residual config rows for removed subsystems:
-- 1. Bunny Stream Mirror (bunny_stream_mirrors)
-- 2. Backblaze B2 Mirror (softwatch_backblaze_mirrors)
-- 3. RiveStream Provider & TMDB matching (playback_provider_settings, tmdb_match_reviews, tmdb_id columns)
-- 4. Ad Blocker (ad_blocker_settings and fallback log rows)

DROP TABLE IF EXISTS public.bunny_stream_mirrors CASCADE;
DROP TABLE IF EXISTS public.softwatch_backblaze_mirrors CASCADE;
DROP TABLE IF EXISTS public.playback_provider_settings CASCADE;
DROP TABLE IF EXISTS public.tmdb_match_reviews CASCADE;
DROP TABLE IF EXISTS public.ad_blocker_settings CASCADE;

ALTER TABLE IF EXISTS public.movies DROP COLUMN IF EXISTS tmdb_id;
ALTER TABLE IF EXISTS public.series DROP COLUMN IF EXISTS tmdb_id;

DELETE FROM public.munowatch_sync_logs
WHERE trigger_type IN (
  'app_settings_ad_blocker',
  'ad_blocker_settings',
  'bunny_mirror_settings',
  'backblaze_mirror_settings',
  'rivestream_settings'
);

DELETE FROM public.admin_audit_logs
WHERE action IN (
  'ad_blocker_updated',
  'bunny_mirror_started',
  'bunny_mirror_updated',
  'backblaze_mirror_started',
  'backblaze_mirror_updated',
  'rivestream_settings_updated',
  'tmdb_match_reviewed'
);
