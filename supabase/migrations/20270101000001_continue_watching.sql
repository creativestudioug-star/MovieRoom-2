-- Continue Watching & Watched status migration
-- Extends public.user_watch_history (creating it if absent) and public.watch_history
-- with full progress, completion, hidden-from-row, and series episode tracking.
-- Does NOT edit any earlier migration files.

CREATE TABLE IF NOT EXISTS public.user_watch_history (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  item_key text NOT NULL,
  media_type text NOT NULL CHECK (media_type IN ('movie', 'episode')),
  catalog text NOT NULL DEFAULT 'translated' CHECK (catalog IN ('translated', 'non_translated')),
  content_id text NULL,
  episode_id text NULL,
  slug text NULL,
  detail_path text NULL,
  series_key text NULL,
  series_slug text NULL,
  series_title text NULL,
  title text NOT NULL,
  episode_title text NULL,
  poster_url text NULL,
  thumbnail_url text NULL,
  watch_url text NOT NULL,
  detail_url text NOT NULL,
  season_number integer NULL,
  episode_number integer NULL,
  next_episode jsonb NULL,
  position_seconds integer NOT NULL DEFAULT 0 CHECK (position_seconds >= 0),
  duration_seconds integer NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  watched_seconds integer NOT NULL DEFAULT 0 CHECK (watched_seconds >= 0),
  finished boolean NOT NULL DEFAULT false,
  finished_at timestamptz NULL,
  hidden_from_row boolean NOT NULL DEFAULT false,
  last_watched_at timestamptz NOT NULL DEFAULT now(),
  updated_at_ms bigint NOT NULL DEFAULT 0,
  removed_from_continue boolean NOT NULL DEFAULT false,
  removed_from_history boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_key)
);

-- Add new columns safely if public.user_watch_history already existed from runtime bootstrap
ALTER TABLE public.user_watch_history
  ADD COLUMN IF NOT EXISTS episode_id text NULL,
  ADD COLUMN IF NOT EXISTS watched_seconds integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS finished boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS finished_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS hidden_from_row boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_watched_at timestamptz NOT NULL DEFAULT now();

-- Ensure non-negative check on watched_seconds
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'user_watch_history_watched_seconds_nonneg'
      AND conrelid = 'public.user_watch_history'::regclass
  ) THEN
    ALTER TABLE public.user_watch_history
      ADD CONSTRAINT user_watch_history_watched_seconds_nonneg CHECK (watched_seconds >= 0);
  END IF;
END $$;

-- Backfill hidden_from_row / finished / last_watched_at for existing rows
UPDATE public.user_watch_history
SET
  hidden_from_row = true
WHERE removed_from_continue = true
  AND hidden_from_row = false;

UPDATE public.user_watch_history
SET
  finished = true,
  finished_at = COALESCE(finished_at, updated_at)
WHERE finished = false
  AND duration_seconds > 0
  AND position_seconds >= (duration_seconds * 0.95);

UPDATE public.user_watch_history
SET
  last_watched_at = to_timestamp(updated_at_ms / 1000.0)
WHERE updated_at_ms > 0
  AND last_watched_at IS DISTINCT FROM to_timestamp(updated_at_ms / 1000.0);

-- Indexes for fast single-query Continue Watching & batch watched-status lookups
CREATE INDEX IF NOT EXISTS user_watch_history_user_updated_idx
  ON public.user_watch_history (user_id, updated_at_ms DESC);

CREATE INDEX IF NOT EXISTS user_watch_history_continue_idx
  ON public.user_watch_history (user_id, last_watched_at DESC, updated_at_ms DESC)
  WHERE hidden_from_row = false AND removed_from_history = false;

CREATE INDEX IF NOT EXISTS user_watch_history_user_series_idx
  ON public.user_watch_history (user_id, series_key, last_watched_at DESC)
  WHERE series_key IS NOT NULL AND removed_from_history = false;

CREATE INDEX IF NOT EXISTS user_watch_history_user_content_idx
  ON public.user_watch_history (user_id, content_id)
  WHERE content_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS user_watch_history_user_slug_idx
  ON public.user_watch_history (user_id, slug)
  WHERE slug IS NOT NULL;

CREATE INDEX IF NOT EXISTS user_watch_history_user_detail_path_idx
  ON public.user_watch_history (user_id, detail_path)
  WHERE detail_path IS NOT NULL;

-- Strict Row-Level Security: each user reads and writes only their own rows
ALTER TABLE public.user_watch_history ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.user_watch_history FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_watch_history TO authenticated;
GRANT ALL ON TABLE public.user_watch_history TO service_role;

DROP POLICY IF EXISTS user_watch_history_own_all ON public.user_watch_history;
DROP POLICY IF EXISTS user_watch_history_own_select ON public.user_watch_history;
DROP POLICY IF EXISTS user_watch_history_own_insert ON public.user_watch_history;
DROP POLICY IF EXISTS user_watch_history_own_update ON public.user_watch_history;
DROP POLICY IF EXISTS user_watch_history_own_delete ON public.user_watch_history;

CREATE POLICY user_watch_history_own_select ON public.user_watch_history
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY user_watch_history_own_insert ON public.user_watch_history
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY user_watch_history_own_update ON public.user_watch_history
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY user_watch_history_own_delete ON public.user_watch_history
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- Mirror the same metadata columns onto legacy public.watch_history (UUID movie/episode rows)
ALTER TABLE public.watch_history
  ADD COLUMN IF NOT EXISTS watched_seconds integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS finished boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS finished_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS hidden_from_row boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_watched_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS season_number integer NULL,
  ADD COLUMN IF NOT EXISTS episode_number integer NULL;

CREATE INDEX IF NOT EXISTS watch_history_user_continue_idx
  ON public.watch_history (user_id, last_watched_at DESC)
  WHERE hidden_from_row = false;

-- Keep legacy public.watch_history RLS strictly per-user
ALTER TABLE public.watch_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.watch_history FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.watch_history TO authenticated;
GRANT ALL ON TABLE public.watch_history TO service_role;
