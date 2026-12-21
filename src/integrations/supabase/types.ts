export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.18"
  }
  public: {
    Tables: {
      categories: {
        Row: {
          created_at: string
          description: string
          id: string
          name: string
          slug: string
        }
        Insert: {
          created_at?: string
          description?: string
          id?: string
          name: string
          slug: string
        }
        Update: {
          created_at?: string
          description?: string
          id?: string
          name?: string
          slug?: string
        }
        Relationships: []
      }
          episodes: {
        Row: {
          created_at: string
          description: string
          duration_minutes: number
          episode_number: number
          id: string
          munowatch_episode_id: string | null
          munowatch_series_code: string | null
          munowatch_size: string
          munowatch_synced_at: string | null
          season_id: string | null
          season_number: number
          series_id: string
          thumbnail_url: string
          title: string
          updated_at: string
          yocinema_episode_id: string | null
          yocinema_synced_at: string | null
        }
        Insert: {
          created_at?: string
          description?: string
          duration_minutes?: number
          episode_number?: number
          id?: string
          munowatch_episode_id?: string | null
          munowatch_series_code?: string | null
          munowatch_size?: string
          munowatch_synced_at?: string | null
          season_id?: string | null
          season_number?: number
          series_id: string
          thumbnail_url?: string
          title: string
          updated_at?: string
          yocinema_episode_id?: string | null
          yocinema_synced_at?: string | null
        }
        Update: {
          created_at?: string
          description?: string
          duration_minutes?: number
          episode_number?: number
          id?: string
          munowatch_episode_id?: string | null
          munowatch_series_code?: string | null
          munowatch_size?: string
          munowatch_synced_at?: string | null
          season_id?: string | null
          season_number?: number
          series_id?: string
          thumbnail_url?: string
          title?: string
          updated_at?: string
          yocinema_episode_id?: string | null
          yocinema_synced_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "episodes_season_id_fkey"
            columns: ["season_id"]
            isOneToOne: false
            referencedRelation: "seasons"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "episodes_series_id_fkey"
            columns: ["series_id"]
            isOneToOne: false
            referencedRelation: "series"
            referencedColumns: ["id"]
          },
        ]
      }
      free_previews: {
        Row: {
          content_key: string
          created_at: string
          id: string
          last_beat_at: string | null
          seconds_used: number
          user_id: string
        }
        Insert: {
          content_key: string
          created_at?: string
          id?: string
          last_beat_at?: string | null
          seconds_used?: number
          user_id: string
        }
        Update: {
          content_key?: string
          created_at?: string
          id?: string
          last_beat_at?: string | null
          seconds_used?: number
          user_id?: string
        }
        Relationships: []
      }
      genres: {
        Row: {
          created_at: string
          id: string
          name: string
          slug: string
        }
        Insert: {
          created_at?: string
          id?: string
          name: string
          slug: string
        }
        Update: {
          created_at?: string
          id?: string
          name?: string
          slug?: string
        }
        Relationships: []
      }
      media_sources: {
        Row: {
          bunny_duration_seconds: number | null
          bunny_encode_progress: number | null
          bunny_status: string | null
          bunny_thumbnail_url: string | null
          bunny_video_id: string | null
          created_at: string
          episode_id: string | null
          id: string
          movie_id: string | null
          cdn_domain?: string | null
          fallback_urls?: string[] | null
          last_verified_at?: string | null
          munowatch_movie_id: string | null
          munowatch_series_code: string | null
          playback_url?: string | null
          subtitle_label: string | null
          subtitle_url: string | null
          updated_at: string
          url_status?: string | null
          video_path: string | null
          video_url: string | null
          yocinema_episode: number | null
          yocinema_movie_id: string | null
          yocinema_season: number | null
        }
        Insert: {
          bunny_duration_seconds?: number | null
          bunny_encode_progress?: number | null
          bunny_status?: string | null
          bunny_thumbnail_url?: string | null
          bunny_video_id?: string | null
          cdn_domain?: string | null
          created_at?: string
          episode_id?: string | null
          fallback_urls?: string[] | null
          id?: string
          last_verified_at?: string | null
          movie_id?: string | null
          munowatch_movie_id?: string | null
          munowatch_series_code?: string | null
          playback_url?: string | null
          subtitle_label?: string | null
          subtitle_url?: string | null
          updated_at?: string
          url_status?: string | null
          video_path?: string | null
          video_url?: string | null
          yocinema_episode?: number | null
          yocinema_movie_id?: string | null
          yocinema_season?: number | null
        }
        Update: {
          bunny_duration_seconds?: number | null
          bunny_encode_progress?: number | null
          bunny_status?: string | null
          bunny_thumbnail_url?: string | null
          bunny_video_id?: string | null
          cdn_domain?: string | null
          created_at?: string
          episode_id?: string | null
          fallback_urls?: string[] | null
          id?: string
          last_verified_at?: string | null
          movie_id?: string | null
          munowatch_movie_id?: string | null
          munowatch_series_code?: string | null
          playback_url?: string | null
          subtitle_label?: string | null
          subtitle_url?: string | null
          updated_at?: string
          url_status?: string | null
          video_path?: string | null
          video_url?: string | null
          yocinema_episode?: number | null
          yocinema_movie_id?: string | null
          yocinema_season?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "media_sources_episode_id_fkey"
            columns: ["episode_id"]
            isOneToOne: true
            referencedRelation: "episodes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "media_sources_movie_id_fkey"
            columns: ["movie_id"]
            isOneToOne: true
            referencedRelation: "movies"
            referencedColumns: ["id"]
          },
        ]
      }
      movie_categories: {
        Row: {
          category_id: string
          movie_id: string
        }
        Insert: {
          category_id: string
          movie_id: string
        }
        Update: {
          category_id?: string
          movie_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "movie_categories_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "movie_categories_movie_id_fkey"
            columns: ["movie_id"]
            isOneToOne: false
            referencedRelation: "movies"
            referencedColumns: ["id"]
          },
        ]
      }
      movie_genres: {
        Row: {
          genre_id: string
          movie_id: string
        }
        Insert: {
          genre_id: string
          movie_id: string
        }
        Update: {
          genre_id?: string
          movie_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "movie_genres_genre_id_fkey"
            columns: ["genre_id"]
            isOneToOne: false
            referencedRelation: "genres"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "movie_genres_movie_id_fkey"
            columns: ["movie_id"]
            isOneToOne: false
            referencedRelation: "movies"
            referencedColumns: ["id"]
          },
        ]
      }
      movies: {
        Row: {
          age_rating: string
          backdrop_url: string
          cast_details: Json
          cast_members: string[]
          country: string
          created_at: string
          crew: Json
          description: string
          director: string
          duration_minutes: number
          external_movie_id?: string | null
          id: string
          imdb_rating_count: number
          is_featured: boolean
          munowatch_id: string | null
          munowatch_quality: string
          munowatch_section: string
          munowatch_series_code: string | null
          munowatch_size: string
          munowatch_synced_at: string | null
          playback_cdn_domain?: string | null
          playback_fallback_urls?: string[] | null
          playback_provider?: string | null
          playback_url?: string | null
          playback_url_last_error?: string | null
          playback_url_status?: string | null
          playback_url_verified_at?: string | null
          poster_url: string
          published: boolean
          qualities: string[]
          rating: number
          release_year: number
          slug: string
          stills_url: string
          title: string
          trailer_url: string
          updated_at: string
          view_count: number
          vj_name: string
          yocinema_id: string | null
          yocinema_synced_at: string | null
        }
        Insert: {
          age_rating?: string
          backdrop_url?: string
          cast_details?: Json
          cast_members?: string[]
          country?: string
          created_at?: string
          crew?: Json
          description?: string
          director?: string
          duration_minutes?: number
          external_movie_id?: string | null
          id?: string
          imdb_rating_count?: number
          is_featured?: boolean
          munowatch_id?: string | null
          munowatch_quality?: string
          munowatch_section?: string
          munowatch_series_code?: string | null
          munowatch_size?: string
          munowatch_synced_at?: string | null
          playback_cdn_domain?: string | null
          playback_fallback_urls?: string[] | null
          playback_provider?: string | null
          playback_url?: string | null
          playback_url_last_error?: string | null
          playback_url_status?: string | null
          playback_url_verified_at?: string | null
          poster_url?: string
          published?: boolean
          qualities?: string[]
          rating?: number
          release_year?: number
          slug: string
          stills_url?: string
          title: string
          trailer_url?: string
          updated_at?: string
          view_count?: number
          vj_name?: string
          yocinema_id?: string | null
          yocinema_synced_at?: string | null
        }
        Update: {
          age_rating?: string
          backdrop_url?: string
          cast_details?: Json
          cast_members?: string[]
          country?: string
          created_at?: string
          crew?: Json
          description?: string
          director?: string
          duration_minutes?: number
          external_movie_id?: string | null
          id?: string
          imdb_rating_count?: number
          is_featured?: boolean
          munowatch_id?: string | null
          munowatch_quality?: string
          munowatch_section?: string
          munowatch_series_code?: string | null
          munowatch_size?: string
          munowatch_synced_at?: string | null
          playback_cdn_domain?: string | null
          playback_fallback_urls?: string[] | null
          playback_provider?: string | null
          playback_url?: string | null
          playback_url_last_error?: string | null
          playback_url_status?: string | null
          playback_url_verified_at?: string | null
          poster_url?: string
          published?: boolean
          qualities?: string[]
          rating?: number
          release_year?: number
          slug?: string
          stills_url?: string
          title?: string
          trailer_url?: string
          updated_at?: string
          view_count?: number
          vj_name?: string
          yocinema_id?: string | null
          yocinema_synced_at?: string | null
        }
        Relationships: []
      }
      payments: {
        Row: {
          amount_ugx: number
          created_at: string
          failure_reason: string | null
          id: string
          phone: string
          plan_id: string
          provider: string
          provider_reference: string | null
          provider_uuid: string | null
          raw: Json | null
          reference: string
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          amount_ugx: number
          created_at?: string
          failure_reason?: string | null
          id?: string
          phone?: string
          plan_id: string
          provider?: string
          provider_reference?: string | null
          provider_uuid?: string | null
          raw?: Json | null
          reference?: string
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          amount_ugx?: number
          created_at?: string
          failure_reason?: string | null
          id?: string
          phone?: string
          plan_id?: string
          provider?: string
          provider_reference?: string | null
          provider_uuid?: string | null
          raw?: Json | null
          reference?: string
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "payments_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "subscription_plans"
            referencedColumns: ["id"]
          },
        ]
      }
      profiles: {
        Row: {
          avatar_url: string | null
          content_preference: string | null
          created_at: string
          email: string
          full_name: string
          id: string
          phone: string
          updated_at: string
        }
        Insert: {
          avatar_url?: string | null
          content_preference?: string | null
          created_at?: string
          email?: string
          full_name?: string
          id: string
          phone?: string
          updated_at?: string
        }
        Update: {
          avatar_url?: string | null
          content_preference?: string | null
          created_at?: string
          email?: string
          full_name?: string
          id?: string
          phone?: string
          updated_at?: string
        }
        Relationships: []
      }
      seasons: {
        Row: {
          created_at: string
          description: string
          id: string
          poster_url: string
          release_year: number | null
          season_number: number
          series_id: string
          title: string
          updated_at: string
          yocinema_season_id: string | null
          yocinema_synced_at: string | null
        }
        Insert: {
          created_at?: string
          description?: string
          id?: string
          poster_url?: string
          release_year?: number | null
          season_number: number
          series_id: string
          title?: string
          updated_at?: string
          yocinema_season_id?: string | null
          yocinema_synced_at?: string | null
        }
        Update: {
          created_at?: string
          description?: string
          id?: string
          poster_url?: string
          release_year?: number | null
          season_number?: number
          series_id?: string
          title?: string
          updated_at?: string
          yocinema_season_id?: string | null
          yocinema_synced_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "seasons_series_id_fkey"
            columns: ["series_id"]
            isOneToOne: false
            referencedRelation: "series"
            referencedColumns: ["id"]
          },
        ]
      }
      series: {
        Row: {
          age_rating: string
          backdrop_url: string
          cast_details: Json
          cast_members: string[]
          country: string
          created_at: string
          crew: Json
          description: string
          genre: string
          id: string
          imdb_rating_count: number
          is_featured: boolean
          munowatch_id: string | null
          munowatch_series_code: string | null
          munowatch_synced_at: string | null
          poster_url: string
          published: boolean
          rating: number
          release_year: number
          slug: string
          title: string
          trailer_url: string
          updated_at: string
          vj_name: string
          yocinema_id: string | null
          yocinema_synced_at: string | null
        }
        Insert: {
          age_rating?: string
          backdrop_url?: string
          cast_details?: Json
          cast_members?: string[]
          country?: string
          created_at?: string
          crew?: Json
          description?: string
          genre?: string
          id?: string
          imdb_rating_count?: number
          is_featured?: boolean
          munowatch_id?: string | null
          munowatch_series_code?: string | null
          munowatch_synced_at?: string | null
          poster_url?: string
          published?: boolean
          rating?: number
          release_year?: number
          slug: string
          title: string
          trailer_url?: string
          updated_at?: string
          vj_name?: string
          yocinema_id?: string | null
          yocinema_synced_at?: string | null
        }
        Update: {
          age_rating?: string
          backdrop_url?: string
          cast_details?: Json
          cast_members?: string[]
          country?: string
          created_at?: string
          crew?: Json
          description?: string
          genre?: string
          id?: string
          imdb_rating_count?: number
          is_featured?: boolean
          munowatch_id?: string | null
          munowatch_series_code?: string | null
          munowatch_synced_at?: string | null
          poster_url?: string
          published?: boolean
          rating?: number
          release_year?: number
          slug?: string
          title?: string
          trailer_url?: string
          updated_at?: string
          vj_name?: string
          yocinema_id?: string | null
          yocinema_synced_at?: string | null
        }
        Relationships: []
      }
      subscription_plans: {
        Row: {
          active: boolean
          code: string
          description: string
          duration_days: number
          features: string[]
          id: string
          is_recommended: boolean
          name: string
          price_ugx: number
          sort_order: number
        }
        Insert: {
          active?: boolean
          code: string
          description?: string
          duration_days: number
          features?: string[]
          id?: string
          is_recommended?: boolean
          name: string
          price_ugx: number
          sort_order?: number
        }
        Update: {
          active?: boolean
          code?: string
          description?: string
          duration_days?: number
          features?: string[]
          id?: string
          is_recommended?: boolean
          name?: string
          price_ugx?: number
          sort_order?: number
        }
        Relationships: []
      }
      subscriptions: {
        Row: {
          cancelled_at: string | null
          created_at: string
          duration_days: number
          expires_at: string
          id: string
          payment_id: string | null
          plan_id: string
          plan_name: string
          price_ugx: number
          starts_at: string
          user_id: string
        }
        Insert: {
          cancelled_at?: string | null
          created_at?: string
          duration_days?: number
          expires_at: string
          id?: string
          payment_id?: string | null
          plan_id: string
          plan_name?: string
          price_ugx?: number
          starts_at?: string
          user_id: string
        }
        Update: {
          cancelled_at?: string | null
          created_at?: string
          duration_days?: number
          expires_at?: string
          id?: string
          payment_id?: string | null
          plan_id?: string
          plan_name?: string
          price_ugx?: number
          starts_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "subscriptions_payment_id_fkey"
            columns: ["payment_id"]
            isOneToOne: true
            referencedRelation: "payments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "subscriptions_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "subscription_plans"
            referencedColumns: ["id"]
          },
        ]
      }
      user_roles: {
        Row: {
          id: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        Insert: {
          id?: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        Update: {
          id?: string
          role?: Database["public"]["Enums"]["app_role"]
          user_id?: string
        }
        Relationships: []
      }
      watch_history: {
        Row: {
          duration_seconds: number
          episode_id: string | null
          id: string
          movie_id: string | null
          position_seconds: number
          updated_at: string
          user_id: string
        }
        Insert: {
          duration_seconds?: number
          episode_id?: string | null
          id?: string
          movie_id?: string | null
          position_seconds?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          duration_seconds?: number
          episode_id?: string | null
          id?: string
          movie_id?: string | null
          position_seconds?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "watch_history_episode_id_fkey"
            columns: ["episode_id"]
            isOneToOne: false
            referencedRelation: "episodes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "watch_history_movie_id_fkey"
            columns: ["movie_id"]
            isOneToOne: false
            referencedRelation: "movies"
            referencedColumns: ["id"]
          },
        ]
      }
      watchlist: {
        Row: {
          created_at: string
          id: string
          movie_id: string
          user_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          movie_id: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          movie_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "watchlist_movie_id_fkey"
            columns: ["movie_id"]
            isOneToOne: false
            referencedRelation: "movies"
            referencedColumns: ["id"]
          },
        ]
      }
      playback_failure_reports: {
        Row: {
          cdn_domain: string | null
          created_at: string
          episode_id: string | null
          error_code: string
          error_message: string
          external_movie_id: string | null
          http_status: number | null
          id: string
          movie_id: string | null
          network_type: string
          platform: string
          playback_url: string
          position_seconds: number
          provider: string
          resolved: boolean
          title: string
          user_id: string | null
        }
        Insert: {
          cdn_domain?: string | null
          created_at?: string
          episode_id?: string | null
          error_code?: string
          error_message?: string
          external_movie_id?: string | null
          http_status?: number | null
          id?: string
          movie_id?: string | null
          network_type?: string
          platform?: string
          playback_url?: string
          position_seconds?: number
          provider?: string
          resolved?: boolean
          title?: string
          user_id?: string | null
        }
        Update: {
          cdn_domain?: string | null
          created_at?: string
          episode_id?: string | null
          error_code?: string
          error_message?: string
          external_movie_id?: string | null
          http_status?: number | null
          id?: string
          movie_id?: string | null
          network_type?: string
          platform?: string
          playback_url?: string
          position_seconds?: number
          provider?: string
          resolved?: boolean
          title?: string
          user_id?: string | null
        }
        Relationships: []
      }
      streaming_import_runs: {
        Row: {
          created_at: string
          domain_distribution: Json
          duplicate_count: number
          duplicate_samples: Json
          error_logs: Json
          filename: string
          finished_at: string | null
          id: string
          invalid_url_count: number
          matched_count: number
          mismatch_samples: Json
          missing_url_count: number
          parsed_records: number
          preview_url_count: number
          skipped_verified_count: number
          status: string
          title_mismatch_count: number
          total_lines: number
          triggered_by: string | null
          triggered_by_email: string
          updated_count: number
        }
        Insert: {
          created_at?: string
          domain_distribution?: Json
          duplicate_count?: number
          duplicate_samples?: Json
          error_logs?: Json
          filename: string
          finished_at?: string | null
          id?: string
          invalid_url_count?: number
          matched_count?: number
          mismatch_samples?: Json
          missing_url_count?: number
          parsed_records?: number
          preview_url_count?: number
          skipped_verified_count?: number
          status?: string
          title_mismatch_count?: number
          total_lines?: number
          triggered_by?: string | null
          triggered_by_email?: string
          updated_count?: number
        }
        Update: {
          created_at?: string
          domain_distribution?: Json
          duplicate_count?: number
          duplicate_samples?: Json
          error_logs?: Json
          filename?: string
          finished_at?: string | null
          id?: string
          invalid_url_count?: number
          matched_count?: number
          mismatch_samples?: Json
          missing_url_count?: number
          parsed_records?: number
          preview_url_count?: number
          skipped_verified_count?: number
          status?: string
          title_mismatch_count?: number
          total_lines?: number
          triggered_by?: string | null
          triggered_by_email?: string
          updated_count?: number
        }
        Relationships: []
      }
      streaming_link_entries: {
        Row: {
          accepts_ranges: boolean | null
          alternative_urls: string[]
          category_name: string
          cdn_domain: string | null
          content_type: string | null
          created_at: string
          db_title: string | null
          episode_id: string | null
          external_movie_id: string
          file_title: string
          http_status: number | null
          id: string
          is_duplicate: boolean
          last_error: string | null
          last_verified_at: string | null
          movie_id: string | null
          playback_url: string | null
          raw_url: string
          source_file: string
          title_mismatch: boolean
          updated_at: string
          url_kind: string
          verification_status: string
          vj_name: string
        }
        Insert: {
          accepts_ranges?: boolean | null
          alternative_urls?: string[]
          category_name?: string
          cdn_domain?: string | null
          content_type?: string | null
          created_at?: string
          db_title?: string | null
          episode_id?: string | null
          external_movie_id: string
          file_title?: string
          http_status?: number | null
          id?: string
          is_duplicate?: boolean
          last_error?: string | null
          last_verified_at?: string | null
          movie_id?: string | null
          playback_url?: string | null
          raw_url?: string
          source_file?: string
          title_mismatch?: boolean
          updated_at?: string
          url_kind?: string
          verification_status?: string
          vj_name?: string
        }
        Update: {
          accepts_ranges?: boolean | null
          alternative_urls?: string[]
          category_name?: string
          cdn_domain?: string | null
          content_type?: string | null
          created_at?: string
          db_title?: string | null
          episode_id?: string | null
          external_movie_id?: string
          file_title?: string
          http_status?: number | null
          id?: string
          is_duplicate?: boolean
          last_error?: string | null
          last_verified_at?: string | null
          movie_id?: string | null
          playback_url?: string | null
          raw_url?: string
          source_file?: string
          title_mismatch?: boolean
          updated_at?: string
          url_kind?: string
          verification_status?: string
          vj_name?: string
        }
        Relationships: []
      }
      yocinema_api_config: {
        Row: {
          base_url: string
          default_audio_type: string
          id: string
          last_connected_at: string | null
          last_sync_at: string | null
          last_sync_status: string | null
          provider: string
          rate_limit_max: number | null
          rate_limit_remaining: number | null
          rate_limit_updated_at: string | null
          sync_enabled: boolean
          sync_interval_minutes: number
          updated_at: string
        }
        Insert: {
          base_url?: string
          default_audio_type?: string
          id?: string
          last_connected_at?: string | null
          last_sync_at?: string | null
          last_sync_status?: string | null
          provider?: string
          rate_limit_max?: number | null
          rate_limit_remaining?: number | null
          rate_limit_updated_at?: string | null
          sync_enabled?: boolean
          sync_interval_minutes?: number
          updated_at?: string
        }
        Update: {
          base_url?: string
          default_audio_type?: string
          id?: string
          last_connected_at?: string | null
          last_sync_at?: string | null
          last_sync_status?: string | null
          provider?: string
          rate_limit_max?: number | null
          rate_limit_remaining?: number | null
          rate_limit_updated_at?: string | null
          sync_enabled?: boolean
          sync_interval_minutes?: number
          updated_at?: string
        }
        Relationships: []
      }
      yocinema_error_logs: {
        Row: {
          context: Json
          endpoint: string
          error_code: string | null
          http_status: number | null
          id: string
          message: string
          occurred_at: string
          sync_log_id: string | null
        }
        Insert: {
          context?: Json
          endpoint: string
          error_code?: string | null
          http_status?: number | null
          id?: string
          message: string
          occurred_at?: string
          sync_log_id?: string | null
        }
        Update: {
          context?: Json
          endpoint?: string
          error_code?: string | null
          http_status?: number | null
          id?: string
          message?: string
          occurred_at?: string
          sync_log_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "yocinema_error_logs_sync_log_id_fkey"
            columns: ["sync_log_id"]
            isOneToOne: false
            referencedRelation: "yocinema_sync_logs"
            referencedColumns: ["id"]
          },
        ]
      }
      yocinema_sync_logs: {
        Row: {
          created_at: string
          episodes_synced: number
          errors: Json
          finished_at: string | null
          id: string
          last_error: string | null
          movies_synced: number
          newly_added: number
          seasons_synced: number
          series_synced: number
          started_at: string
          status: string
          trigger_type: string
        }
        Insert: {
          created_at?: string
          episodes_synced?: number
          errors?: Json
          finished_at?: string | null
          id?: string
          last_error?: string | null
          movies_synced?: number
          newly_added?: number
          seasons_synced?: number
          series_synced?: number
          started_at?: string
          status?: string
          trigger_type?: string
        }
        Update: {
          created_at?: string
          episodes_synced?: number
          errors?: Json
          finished_at?: string | null
          id?: string
          last_error?: string | null
          movies_synced?: number
          newly_added?: number
          seasons_synced?: number
          series_synced?: number
          started_at?: string
          status?: string
          trigger_type?: string
        }
        Relationships: []
      }
      munowatch_live_channels: {
        Row: {
          bitrate: string
          category: string
          current_show: string
          external_id: string
          id: string
          name: string
          playing_url: string
          resolution: string
          synced_at: string
          thumbnail_url: string
          updated_at: string
          viewers: string
          vj_name: string
        }
        Insert: {
          bitrate?: string
          category?: string
          current_show?: string
          external_id: string
          id?: string
          name: string
          playing_url?: string
          resolution?: string
          synced_at?: string
          thumbnail_url?: string
          updated_at?: string
          viewers?: string
          vj_name?: string
        }
        Update: {
          bitrate?: string
          category?: string
          current_show?: string
          external_id?: string
          id?: string
          name?: string
          playing_url?: string
          resolution?: string
          synced_at?: string
          thumbnail_url?: string
          updated_at?: string
          viewers?: string
          vj_name?: string
        }
        Relationships: []
      }
      munowatch_sync_logs: {
        Row: {
          channels_synced: number
          created_at: string
          episodes_synced: number
          errors: Json
          finished_at: string | null
          id: string
          last_error: string | null
          movies_synced: number
          new_titles: Json
          newly_added: number
          seasons_synced: number
          series_synced: number
          started_at: string
          stats_snapshot: Json
          status: string
          trigger_type: string
        }
        Insert: {
          channels_synced?: number
          created_at?: string
          episodes_synced?: number
          errors?: Json
          finished_at?: string | null
          id?: string
          last_error?: string | null
          movies_synced?: number
          new_titles?: Json
          newly_added?: number
          seasons_synced?: number
          series_synced?: number
          started_at?: string
          stats_snapshot?: Json
          status?: string
          trigger_type?: string
        }
        Update: {
          channels_synced?: number
          created_at?: string
          episodes_synced?: number
          errors?: Json
          finished_at?: string | null
          id?: string
          last_error?: string | null
          movies_synced?: number
          new_titles?: Json
          newly_added?: number
          seasons_synced?: number
          series_synced?: number
          started_at?: string
          stats_snapshot?: Json
          status?: string
          trigger_type?: string
        }
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      has_role: {
        Args: {
          _role: Database["public"]["Enums"]["app_role"]
          _user_id: string
        }
        Returns: boolean
      }
    }
    Enums: {
      app_role: "admin" | "user"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      app_role: ["admin", "user"],
    },
  },
} as const
