-- Restrict direct CDN playback URL columns from anon and authenticated roles.
-- Server-side streaming and download handlers read these columns using service_role.
-- Safe and idempotent to run multiple times.

DO $$
DECLARE
  movies_cols text;
  media_sources_cols text;
BEGIN
  -- 1. public.movies: replace table-level SELECT with column-level SELECT excluding playback URLs
  IF to_regclass('public.movies') IS NOT NULL THEN
    REVOKE SELECT ON TABLE public.movies FROM PUBLIC, anon, authenticated;

    SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
      INTO movies_cols
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'movies'
      AND column_name NOT IN (
        'playback_url',
        'playback_fallback_urls',
        'playback_url_last_error'
      );

    IF movies_cols IS NOT NULL THEN
      EXECUTE format('GRANT SELECT (%s) ON TABLE public.movies TO anon, authenticated', movies_cols);
    END IF;

    GRANT ALL ON TABLE public.movies TO service_role;
  END IF;

  -- 2. public.media_sources: replace table-level SELECT with column-level SELECT excluding raw playback URLs
  IF to_regclass('public.media_sources') IS NOT NULL THEN
    REVOKE SELECT ON TABLE public.media_sources FROM PUBLIC, anon, authenticated;

    SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
      INTO media_sources_cols
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'media_sources'
      AND column_name NOT IN (
        'playback_url',
        'fallback_urls',
        'video_url',
        'video_path'
      );

    IF media_sources_cols IS NOT NULL THEN
      EXECUTE format('GRANT SELECT (%s) ON TABLE public.media_sources TO authenticated', media_sources_cols);
    END IF;

    GRANT ALL ON TABLE public.media_sources TO service_role;
  END IF;
END $$;
