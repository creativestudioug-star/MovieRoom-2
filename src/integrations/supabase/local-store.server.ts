import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

interface LocalUser {
  id: string;
  email: string;
  passwordHash: string;
  user_metadata: Record<string, unknown>;
  created_at: string;
  tokenVersion?: number;
}

interface LocalPasswordResetToken {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAtMs: number;
  usedAtMs: number | null;
  invalidated: boolean;
  createdAtMs: number;
}

interface LocalDbState {
  users: LocalUser[];
  profiles: Row[];
  user_roles: Row[];
  genres: Row[];
  categories: Row[];
  movies: Row[];
  movie_genres: Row[];
  movie_categories: Row[];
  series: Row[];
  seasons: Row[];
  episodes: Row[];
  media_sources: Row[];
  subscription_plans: Row[];
  payments: Row[];
  subscriptions: Row[];
  watch_history: Row[];
  watchlist: Row[];
  free_previews: Row[];
  yocinema_sync_logs: Row[];
  yocinema_error_logs: Row[];
  yocinema_api_config: Row[];
  munowatch_sync_logs: Row[];
  munowatch_live_channels: Row[];
  android_app_releases: Row[];
  android_apk_downloads: Row[];
  referral_codes: Row[];
  referrals: Row[];
  referral_rewards: Row[];
  referral_withdrawals: Row[];
  referral_settings: Row[];
  referral_audit_logs: Row[];
  user_devices: Row[];
  device_settings: Row[];
  device_events: Row[];
  promo_codes: Row[];
  promo_code_redemptions: Row[];
  promo_redemption_attempts: Row[];
  user_promo_onboarding: Row[];
  admin_audit_logs: Row[];
  app_settings: Row[];
  password_reset_tokens: LocalPasswordResetToken[];
}

function getDbFile() {
  if (process.env["MOVIESTREAM_LOCAL_DB_FILE"]) {
    return process.env["MOVIESTREAM_LOCAL_DB_FILE"];
  }
  if (process.env["VITEST"]) {
    return path.join(
      "/tmp",
      `moviestream-local-db-vitest-${process.pid}-${process.env["VITEST_POOL_ID"] ?? "0"}.json`,
    );
  }
  return path.join("/tmp", "moviestream-local-db.json");
}
let ephemeralLocalTokenSecret: string | null = null;

function getLocalTokenSecret(): string {
  const configured = process.env["LOCAL_AUTH_SECRET"]?.trim();
  if (configured) return configured;
  if (!ephemeralLocalTokenSecret) {
    ephemeralLocalTokenSecret = crypto.randomBytes(32).toString("hex");
  }
  return ephemeralLocalTokenSecret;
}

function uuid() {
  return crypto.randomUUID();
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const derived = crypto.scryptSync(password, salt, 32).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(derived, "hex"));
}

export const LOCAL_SESSION_TTL_SECONDS = 60 * 60; // 1 hour
export const PASSWORD_RESET_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes

function hashResetToken(rawToken: string): string {
  return crypto.createHash("sha256").update(`moviestream:pw-reset:${rawToken}`).digest("hex");
}

export function createLocalToken(user: {
  id: string;
  email: string;
  tokenVersion?: number;
  aal?: "aal1" | "aal2";
}): string {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({
      sub: user.id,
      email: user.email,
      ver: user.tokenVersion ?? 1,
      aal: user.aal ?? "aal1",
      exp: Math.floor(Date.now() / 1000) + LOCAL_SESSION_TTL_SECONDS,
    }),
  ).toString("base64url");
  const s = crypto.createHmac("sha256", getLocalTokenSecret()).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${s}`;
}

export function verifyLocalToken(
  token: string,
): { sub: string; email: string; exp: number; aal: "aal1" | "aal2" } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  if (!h || !p || !s) return null;
  const expected = crypto.createHmac("sha256", getLocalTokenSecret()).update(`${h}.${p}`).digest("base64url");
  try {
    const sigBuf = Buffer.from(s);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as {
      sub?: string;
      email?: string;
      exp?: number;
      ver?: number;
      aal?: string;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.sub || typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
    const state = loadState();
    const user = state.users.find((u) => u.id === payload.sub);
    if (user && (user.tokenVersion ?? 1) !== (payload.ver ?? 1)) {
      return null;
    }
    return {
      sub: payload.sub,
      email: payload.email ?? "",
      exp: payload.exp,
      aal: payload.aal === "aal2" ? "aal2" : "aal1",
    };
  } catch {
    return null;
  }
}

export function createLocalPasswordResetToken(
  email: string,
  nowMs = Date.now(),
): { token: string; expiresAtMs: number } | null {
  const state = loadState();
  const cleanEmail = email.trim().toLowerCase();
  const user = state.users.find((u) => u.email === cleanEmail);
  if (!user) return null;
  if (!Array.isArray(state.password_reset_tokens)) {
    state.password_reset_tokens = [];
  }
  const rawToken = crypto.randomBytes(32).toString("base64url");
  const expiresAtMs = nowMs + PASSWORD_RESET_TOKEN_TTL_MS;
  state.password_reset_tokens.push({
    id: uuid(),
    userId: user.id,
    tokenHash: hashResetToken(rawToken),
    expiresAtMs,
    usedAtMs: null,
    invalidated: false,
    createdAtMs: nowMs,
  });
  saveState(state);
  return { token: rawToken, expiresAtMs };
}

export function invalidateLocalPasswordResetTokensForUser(userId: string): void {
  const state = loadState();
  if (!Array.isArray(state.password_reset_tokens)) return;
  let changed = false;
  for (const t of state.password_reset_tokens) {
    if (t.userId === userId && !t.invalidated) {
      t.invalidated = true;
      changed = true;
    }
  }
  if (changed) saveState(state);
}

export function consumeLocalPasswordResetToken(
  rawToken: string,
  newPassword: string,
  nowMs = Date.now(),
): { ok: true; userId: string } | { ok: false; error: string } {
  if (!rawToken || rawToken.length < 16) {
    return { ok: false, error: "Invalid or expired password reset link." };
  }
  if (!newPassword || newPassword.length < 8) {
    return { ok: false, error: "Password must be at least 8 characters." };
  }
  const state = loadState();
  if (!Array.isArray(state.password_reset_tokens)) {
    return { ok: false, error: "Invalid or expired password reset link." };
  }
  const targetHash = hashResetToken(rawToken);
  const entry = state.password_reset_tokens.find((t) => {
    const a = Buffer.from(t.tokenHash);
    const b = Buffer.from(targetHash);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
  if (!entry || entry.invalidated || entry.usedAtMs !== null || entry.expiresAtMs <= nowMs) {
    return { ok: false, error: "Invalid or expired password reset link." };
  }
  const user = state.users.find((u) => u.id === entry.userId);
  if (!user) {
    return { ok: false, error: "Invalid or expired password reset link." };
  }
  entry.usedAtMs = nowMs;
  entry.invalidated = true;
  // Invalidate all other outstanding reset tokens for this user
  for (const other of state.password_reset_tokens) {
    if (other.userId === user.id) {
      other.invalidated = true;
    }
  }
  // Rotate password and increment tokenVersion to revoke all active sessions
  user.passwordHash = hashPassword(newPassword);
  user.tokenVersion = (user.tokenVersion ?? 1) + 1;
  saveState(state);
  return { ok: true, userId: user.id };
}

/** Revokes all active sessions for a single local user by rotating their tokenVersion. */
export function revokeLocalUserSessions(userId: string): boolean {
  if (!userId) return false;
  const state = loadState();
  const user = state.users.find((u) => u.id === userId);
  if (!user) return false;
  user.tokenVersion = (user.tokenVersion ?? 1) + 1;
  saveState(state);
  return true;
}

/**
 * Revokes all active sessions for every non-admin user in the local store while
 * preserving active administrator sessions (used when Maintenance Mode is enabled).
 */
export function revokeNonAdminLocalSessions(): number {
  const state = loadState();
  const adminIds = new Set<string>();
  for (const r of state.user_roles) {
    if (r["role"] === "admin" && typeof r["user_id"] === "string") {
      adminIds.add(r["user_id"]);
    }
  }
  let revoked = 0;
  for (const user of state.users) {
    if (!adminIds.has(user.id)) {
      user.tokenVersion = (user.tokenVersion ?? 1) + 1;
      revoked += 1;
    }
  }
  if (revoked > 0) {
    saveState(state);
  }
  return revoked;
}

function createInitialState(): LocalDbState {
  const genres: Row[] = [
    { id: uuid(), name: "Action", slug: "action" },
    { id: uuid(), name: "Comedy", slug: "comedy" },
    { id: uuid(), name: "Romance", slug: "romance" },
    { id: uuid(), name: "Horror", slug: "horror" },
    { id: uuid(), name: "Drama", slug: "drama" },
    { id: uuid(), name: "Sci-Fi", slug: "sci-fi" },
    { id: uuid(), name: "Thriller", slug: "thriller" },
  ];

  const categories: Row[] = [
    { id: uuid(), name: "African Movies", slug: "african", description: "Stories from across the continent" },
    { id: uuid(), name: "Trending", slug: "trending", description: "What everyone is watching right now" },
    { id: uuid(), name: "Staff Picks", slug: "staff-picks", description: "Hand-picked by the MovieStream team" },
  ];

  const subscription_plans: Row[] = [
    {
      id: uuid(),
      code: "weekly",
      name: "Weekly",
      price_ugx: 3000,
      duration_days: 7,
      description: "",
      features: ["Access to the movie library", "HD streaming where available", "Valid for 7 days"],
      is_recommended: false,
      active: true,
      sort_order: 1,
    },
    {
      id: uuid(),
      code: "monthly",
      name: "Monthly",
      price_ugx: 12000,
      duration_days: 30,
      description: "",
      features: ["Access to the movie library", "HD streaming where available", "Valid for 30 days"],
      is_recommended: true,
      active: true,
      sort_order: 2,
    },
    {
      id: uuid(),
      code: "yearly",
      name: "Yearly",
      price_ugx: 100000,
      duration_days: 365,
      description: "",
      features: ["Access to the movie library", "HD streaming where available", "Valid for 365 days"],
      is_recommended: false,
      active: true,
      sort_order: 3,
    },
  ];

  return {
    users: [],
    profiles: [],
    user_roles: [],
    genres,
    categories,
    movies: [],
    movie_genres: [],
    movie_categories: [],
    series: [],
    seasons: [],
    episodes: [],
    media_sources: [],
    subscription_plans,
    payments: [],
    subscriptions: [],
    watch_history: [],
    watchlist: [],
    free_previews: [],
    yocinema_sync_logs: [],
    yocinema_error_logs: [],
    yocinema_api_config: [
      {
        id: "default",
        provider: "yocinema",
        base_url: "https://api.yocinema.cc.cd/api/v1",
        sync_enabled: true,
        sync_interval_minutes: 360,
        default_audio_type: "translated",
        rate_limit_max: null,
        rate_limit_remaining: null,
        rate_limit_updated_at: null,
        last_connected_at: null,
        last_sync_at: null,
        last_sync_status: null,
        updated_at: new Date().toISOString(),
      },
    ],
    munowatch_sync_logs: [],
    munowatch_live_channels: [],
    android_app_releases: [],
    android_apk_downloads: [],
    referral_codes: [],
    referrals: [],
    referral_rewards: [],
    referral_withdrawals: [],
    referral_settings: [
      {
        id: "default",
        is_enabled: true,
        reward_amount: 500,
        currency: "UGX",
        minimum_withdrawal: 2000,
        withdrawals_enabled: true,
        qualifying_subscription_plans: [],
        first_subscription_only: true,
        manual_review_required: false,
        campaign_start_date: null,
        campaign_end_date: null,
        updated_at: new Date().toISOString(),
      },
    ],
    referral_audit_logs: [],
    user_devices: [],
    device_settings: [
      {
        id: "default",
        max_devices_per_user: 3,
        updated_at: new Date().toISOString(),
      },
    ],
    device_events: [],
    promo_codes: [
      {
        id: uuid(),
        code: "WIRELESS",
        description: "7 days of complimentary MovieStream Premium access for new users",
        benefit_type: "free_premium",
        access_duration_days: 7,
        discount_percentage: null,
        custom_reward_label: null,
        start_date: null,
        expiration_date: null,
        max_redemptions: null,
        redemption_count: 0,
        new_users_only: true,
        is_active: true,
        deleted_at: null,
        created_by: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ],
    promo_code_redemptions: [],
    promo_redemption_attempts: [],
    user_promo_onboarding: [],
    admin_audit_logs: [],
    app_settings: [
      {
        id: "global",
        maintenance_enabled: false,
        maintenance_title: "We’ll Be Back Soon!",
        maintenance_message:
          "We’re currently performing scheduled maintenance to improve your streaming experience. We’ll be back shortly with an even better Movie Stream.",
        maintenance_announcement: "",
        maintenance_end_time: null,
        updated_at: new Date().toISOString(),
        updated_by: null,
      },
    ],
    password_reset_tokens: [],
  };
}

let cachedState: LocalDbState | null = null;
let cachedDbFile: string | null = null;
let cachedMtimeMs = -1;

const REMOVED_LOCAL_TABLES = [
  "playback_provider_settings",
  "tmdb_match_reviews",
  "bunny_stream_mirrors",
  "softwatch_backblaze_mirrors",
  "ad_blocker_settings",
] as const;

const REMOVED_SYNC_LOG_TRIGGERS = new Set([
  "app_settings_ad_blocker",
  "ad_blocker_settings",
  "bunny_mirror_settings",
  "backblaze_mirror_settings",
  "rivestream_settings",
]);

function loadState(): LocalDbState {
  const dbFile = getDbFile();
  try {
    if (fs.existsSync(dbFile)) {
      const mtimeMs = fs.statSync(dbFile).mtimeMs;
      if (cachedState && cachedDbFile === dbFile && mtimeMs === cachedMtimeMs) {
        return cachedState;
      }
      const parsed = JSON.parse(fs.readFileSync(dbFile, "utf8")) as Record<string, unknown>;
      const base = createInitialState();
      const mergedRecord: Record<string, unknown> = { ...base, ...parsed };
      let cleanedLegacyData = false;
      for (const table of REMOVED_LOCAL_TABLES) {
        if (table in mergedRecord) {
          delete mergedRecord[table];
          cleanedLegacyData = true;
        }
      }
      const merged = mergedRecord as unknown as LocalDbState;
      if (Array.isArray(merged.munowatch_sync_logs)) {
        const filteredLogs = merged.munowatch_sync_logs.filter((row) => {
          const trigger = typeof row?.trigger_type === "string" ? row.trigger_type : "";
          return !REMOVED_SYNC_LOG_TRIGGERS.has(trigger);
        });
        if (filteredLogs.length !== merged.munowatch_sync_logs.length) {
          merged.munowatch_sync_logs = filteredLogs;
          cleanedLegacyData = true;
        }
      }
      cachedState = merged;
      cachedDbFile = dbFile;
      cachedMtimeMs = mtimeMs;
      if (cleanedLegacyData) {
        saveState(merged);
      }
      return cachedState;
    }
  } catch {
    // ignore corrupted local cache
  }
  cachedState = createInitialState();
  cachedDbFile = dbFile;
  saveState(cachedState);
  return cachedState;
}

function saveState(state: LocalDbState) {
  const dbFile = getDbFile();
  cachedState = state;
  cachedDbFile = dbFile;
  try {
    fs.writeFileSync(dbFile, JSON.stringify(state), "utf8");
    cachedMtimeMs = fs.statSync(dbFile).mtimeMs;
  } catch {
    // ignore read-only fs errors
  }
}

export type QueryOp = {
  table: keyof LocalDbState;
  action: "select" | "insert" | "update" | "upsert" | "delete";
  select?: string;
  selectOptions?: { count?: string; head?: boolean };
  payload?: unknown;
  upsertOptions?: { onConflict?: string };
  filters: Array<{
    op: "eq" | "neq" | "gt" | "lt" | "gte" | "lte" | "in" | "is" | "not";
    col: string;
    val: unknown;
    subOp?: string;
  }>;
  orders: Array<{ col: string; ascending: boolean }>;
  limit?: number;
  range?: [number, number];
  single?: boolean;
  maybeSingle?: boolean;
};

function matchesFilter(row: Row, f: QueryOp["filters"][number]): boolean {
  const v = row[f.col];
  switch (f.op) {
    case "eq":
      return v === f.val;
    case "neq":
      return v !== f.val;
    case "gt":
      return (v as string | number) > (f.val as string | number);
    case "lt":
      return (v as string | number) < (f.val as string | number);
    case "gte":
      return (v as string | number) >= (f.val as string | number);
    case "lte":
      return (v as string | number) <= (f.val as string | number);
    case "in":
      return Array.isArray(f.val) && f.val.includes(v);
    case "is":
      return v === f.val;
    case "not":
      if (f.subOp === "is") return v !== f.val;
      return v !== f.val;
    default:
      return true;
  }
}

function enrichRow(state: LocalDbState, table: string, row: Row, selectStr?: string): Row {
  if (!selectStr) return { ...row };
  const out: Row = { ...row };

  if (table === "movies") {
    if (selectStr.includes("movie_genres")) {
      out["movie_genres"] = state.movie_genres
        .filter((mg) => mg["movie_id"] === row["id"])
        .map((mg) => ({ genres: state.genres.find((g) => g["id"] === mg["genre_id"]) ?? null }));
    }
    if (selectStr.includes("movie_categories")) {
      out["movie_categories"] = state.movie_categories
        .filter((mc) => mc["movie_id"] === row["id"])
        .map((mc) => ({ categories: state.categories.find((c) => c["id"] === mc["category_id"]) ?? null }));
    }
  } else if (table === "series") {
    if (selectStr.includes("seasons")) {
      out["seasons"] = state.seasons.filter((s) => s["series_id"] === row["id"]).map((s) => ({ ...s }));
    }
    if (selectStr.includes("episodes")) {
      out["episodes"] = state.episodes.filter((e) => e["series_id"] === row["id"]).map((e) => ({ ...e }));
    }
  } else if (table === "episodes") {
    if (selectStr.includes("series")) {
      const s = state.series.find((x) => x["id"] === row["series_id"]);
      out["series"] = s
        ? {
            ...s,
            episodes: selectStr.includes("episodes")
              ? state.episodes.filter((e) => e["series_id"] === s["id"]).map((e) => ({ ...e }))
              : undefined,
          }
        : null;
    }
  } else if (table === "watch_history") {
    if (selectStr.includes("movies")) {
      const m = row["movie_id"] ? state.movies.find((x) => x["id"] === row["movie_id"]) : null;
      out["movies"] = m ? enrichRow(state, "movies", m, selectStr) : null;
    }
    if (selectStr.includes("episodes")) {
      const ep = row["episode_id"] ? state.episodes.find((x) => x["id"] === row["episode_id"]) : null;
      out["episodes"] = ep ? enrichRow(state, "episodes", ep, "series") : null;
    }
  } else if (table === "watchlist") {
    if (selectStr.includes("movies")) {
      const m = state.movies.find((x) => x["id"] === row["movie_id"]);
      out["movies"] = m ? enrichRow(state, "movies", m, selectStr) : null;
    }
  } else if (table === "subscriptions" || table === "payments") {
    if (selectStr.includes("subscription_plans")) {
      out["subscription_plans"] = state.subscription_plans.find((p) => p["id"] === row["plan_id"]) ?? null;
    }
  }
  return out;
}

function defaultCols(table: string, row: Row): Row {
  const now = new Date().toISOString();
  const base: Row = { ...row };
  if (!base["id"] && table !== "movie_genres" && table !== "movie_categories") {
    base["id"] = uuid();
  }
  if (
    !base["created_at"] &&
    [
      "genres",
      "categories",
      "movies",
      "series",
      "seasons",
      "episodes",
      "media_sources",
      "payments",
      "subscriptions",
      "watchlist",
      "free_previews",
      "profiles",
      "yocinema_sync_logs",
      "munowatch_sync_logs",
    ].includes(table)
  ) {
    base["created_at"] = now;
  }
  if (
    !base["updated_at"] &&
    [
      "movies",
      "series",
      "seasons",
      "episodes",
      "media_sources",
      "payments",
      "profiles",
      "watch_history",
      "yocinema_api_config",
      "munowatch_live_channels",
    ].includes(table)
  ) {
    base["updated_at"] = now;
  }
  if (table === "payments" && !base["reference"]) {
    base["reference"] = uuid();
  }
  if (table === "movies") {
    base["cast_members"] ??= [];
    base["qualities"] ??= ["480p", "720p"];
    base["published"] ??= true;
    base["is_featured"] ??= false;
    base["view_count"] ??= 0;
    base["rating"] ??= 7.0;
    base["release_year"] ??= 2024;
    base["duration_minutes"] ??= 90;
    base["age_rating"] ??= "PG-13";
    base["country"] ??= "";
    base["vj_name"] ??= "";
    base["imdb_rating_count"] ??= 0;
    base["stills_url"] ??= "";
    base["cast_details"] ??= [];
    base["crew"] ??= {};
    base["munowatch_id"] ??= null;
    base["munowatch_series_code"] ??= null;
    base["munowatch_section"] ??= "";
    base["munowatch_quality"] ??= "";
    base["munowatch_size"] ??= "";
    base["munowatch_synced_at"] ??= null;
  }
  if (table === "series") {
    base["cast_members"] ??= [];
    base["published"] ??= true;
    base["is_featured"] ??= false;
    base["rating"] ??= 7.0;
    base["release_year"] ??= 2024;
    base["age_rating"] ??= "PG-13";
    base["genre"] ??= "Drama";
    base["country"] ??= "";
    base["vj_name"] ??= "";
    base["imdb_rating_count"] ??= 0;
    base["cast_details"] ??= [];
    base["crew"] ??= {};
    base["munowatch_id"] ??= null;
    base["munowatch_series_code"] ??= null;
    base["munowatch_synced_at"] ??= null;
  }
  if (table === "seasons") {
    base["title"] ??= `Season ${base["season_number"] ?? 1}`;
    base["description"] ??= "";
    base["poster_url"] ??= "";
  }
  if (table === "episodes") {
    base["munowatch_episode_id"] ??= null;
    base["munowatch_series_code"] ??= null;
    base["munowatch_size"] ??= "";
    base["munowatch_synced_at"] ??= null;
  }
  if (table === "media_sources") {
    base["munowatch_movie_id"] ??= null;
    base["munowatch_series_code"] ??= null;
  }
  if (table === "yocinema_sync_logs") {
    base["started_at"] ??= now;
    base["status"] ??= "running";
    base["trigger_type"] ??= "manual";
    base["movies_synced"] ??= 0;
    base["series_synced"] ??= 0;
    base["seasons_synced"] ??= 0;
    base["episodes_synced"] ??= 0;
    base["newly_added"] ??= 0;
    base["errors"] ??= [];
  }
  if (table === "munowatch_sync_logs") {
    base["started_at"] ??= now;
    base["status"] ??= "running";
    base["trigger_type"] ??= "manual";
    base["movies_synced"] ??= 0;
    base["series_synced"] ??= 0;
    base["seasons_synced"] ??= 0;
    base["episodes_synced"] ??= 0;
    base["channels_synced"] ??= 0;
    base["newly_added"] ??= 0;
    base["new_titles"] ??= [];
    base["stats_snapshot"] ??= {};
    base["errors"] ??= [];
  }
  if (table === "munowatch_live_channels") {
    base["category"] ??= "";
    base["bitrate"] ??= "";
    base["resolution"] ??= "";
    base["current_show"] ??= "";
    base["vj_name"] ??= "";
    base["viewers"] ??= "";
    base["thumbnail_url"] ??= "";
    base["playing_url"] ??= "";
    base["synced_at"] ??= now;
  }
  if (table === "yocinema_error_logs") {
    base["context"] ??= {};
    base["occurred_at"] ??= now;
  }
  if (table === "yocinema_api_config") {
    base["id"] ??= "default";
    base["provider"] ??= "yocinema";
    base["base_url"] ??= "https://api.yocinema.cc.cd/api/v1";
    base["sync_enabled"] ??= true;
    base["sync_interval_minutes"] ??= 360;
    base["default_audio_type"] ??= "translated";
  }
  return base;
}

export function executeLocalQuery(q: QueryOp): {
  data: unknown;
  error: { message: string; code?: string } | null;
  count?: number | null;
} {
  const state = loadState();
  const tableRows = state[q.table] as Row[] | undefined;
  if (!tableRows) {
    return { data: null, error: { message: `Table ${String(q.table)} not found` } };
  }

  if (q.action === "select") {
    let rows = tableRows.filter((r) => q.filters.every((f) => matchesFilter(r, f)));
    for (let i = q.orders.length - 1; i >= 0; i--) {
      const ord = q.orders[i]!;
      rows = [...rows].sort((a, b) => {
        const av = a[ord.col];
        const bv = b[ord.col];
        if (av === bv) return 0;
        if (av == null) return 1;
        if (bv == null) return -1;
        const cmp = av < bv ? -1 : 1;
        return ord.ascending ? cmp : -cmp;
      });
    }
    const count = rows.length;
    if (Array.isArray(q.range) && q.range.length === 2) {
      rows = rows.slice(Math.max(0, q.range[0]), Math.max(0, q.range[1] + 1));
    }
    if (typeof q.limit === "number") rows = rows.slice(0, q.limit);
    const enriched = rows.map((r) => enrichRow(state, String(q.table), r, q.select));
    if (q.single) {
      if (enriched.length === 0) return { data: null, error: { message: "Row not found", code: "PGRST116" } };
      return { data: enriched[0], error: null, count };
    }
    if (q.maybeSingle) {
      return { data: enriched[0] ?? null, error: null, count };
    }
    return { data: q.selectOptions?.head ? null : enriched, error: null, count };
  }

  if (q.action === "insert") {
    const rawList = (Array.isArray(q.payload) ? q.payload : [q.payload]) as Row[];
    const items = rawList.map((item) => defaultCols(String(q.table), item));
    if (q.table === "promo_code_redemptions") {
      for (const item of items) {
        const dup = tableRows.some(
          (r) => r["promo_code_id"] === item["promo_code_id"] && r["user_id"] === item["user_id"],
        );
        if (dup) {
          return {
            data: null,
            error: { message: "duplicate key value violates unique constraint", code: "23505" },
          };
        }
      }
    }
    if (q.table === "promo_codes") {
      for (const item of items) {
        const dup = tableRows.some(
          (r) => String(r["code"] ?? "").toUpperCase() === String(item["code"] ?? "").toUpperCase(),
        );
        if (dup) {
          return {
            data: null,
            error: { message: "duplicate key value violates unique constraint", code: "23505" },
          };
        }
      }
    }
    tableRows.push(...items);
    saveState(state);
    const enriched = items.map((r) => enrichRow(state, String(q.table), r, q.select));
    if (q.single) return { data: enriched[0], error: null };
    if (q.maybeSingle) return { data: enriched[0] ?? null, error: null };
    return { data: q.select ? enriched : null, error: null };
  }

  if (q.action === "upsert") {
    const conflictCols = (q.upsertOptions?.onConflict ?? "id").split(",").map((s) => s.trim());
    const items = (Array.isArray(q.payload) ? q.payload : [q.payload]) as Row[];
    const results: Row[] = [];
    for (const raw of items) {
      const idx = tableRows.findIndex((existing) => conflictCols.every((c) => existing[c] != null && existing[c] === raw[c]));
      if (idx >= 0) {
        tableRows[idx] = { ...tableRows[idx], ...raw, updated_at: new Date().toISOString() };
        results.push(tableRows[idx]!);
      } else {
        const created = defaultCols(String(q.table), raw);
        tableRows.push(created);
        results.push(created);
      }
    }
    saveState(state);
    const enriched = results.map((r) => enrichRow(state, String(q.table), r, q.select));
    if (q.single) return { data: enriched[0], error: null };
    if (q.maybeSingle) return { data: enriched[0] ?? null, error: null };
    return { data: q.select ? enriched : null, error: null };
  }

  if (q.action === "update") {
    const updated: Row[] = [];
    const patch = (q.payload ?? {}) as Row;
    for (let i = 0; i < tableRows.length; i++) {
      const r = tableRows[i]!;
      if (q.filters.every((f) => matchesFilter(r, f))) {
        tableRows[i] = { ...r, ...patch };
        updated.push(tableRows[i]!);
      }
    }
    saveState(state);
    const enriched = updated.map((r) => enrichRow(state, String(q.table), r, q.select));
    if (q.single) {
      if (!enriched[0]) return { data: null, error: { message: "Row not found", code: "PGRST116" } };
      return { data: enriched[0], error: null };
    }
    if (q.maybeSingle) return { data: enriched[0] ?? null, error: null };
    return { data: q.select ? enriched : null, error: null };
  }

  if (q.action === "delete") {
    const deleted: Row[] = [];
    const kept: Row[] = [];
    for (const r of tableRows) {
      if (q.filters.every((f) => matchesFilter(r, f))) deleted.push(r);
      else kept.push(r);
    }
    (state[q.table] as Row[]) = kept;
    if (q.table === "movies") {
      const ids = new Set(deleted.map((d) => d["id"]));
      state.movie_genres = state.movie_genres.filter((x) => !ids.has(x["movie_id"]));
      state.movie_categories = state.movie_categories.filter((x) => !ids.has(x["movie_id"]));
      state.media_sources = state.media_sources.filter((x) => !ids.has(x["movie_id"]));
    } else if (q.table === "series") {
      const ids = new Set(deleted.map((d) => d["id"]));
      const epIds = new Set(state.episodes.filter((e) => ids.has(e["series_id"])).map((e) => e["id"]));
      state.seasons = state.seasons.filter((s) => !ids.has(s["series_id"]));
      state.episodes = state.episodes.filter((e) => !ids.has(e["series_id"]));
      state.media_sources = state.media_sources.filter((m) => !epIds.has(m["episode_id"]));
    } else if (q.table === "episodes") {
      const epIds = new Set(deleted.map((d) => d["id"]));
      state.media_sources = state.media_sources.filter((m) => !epIds.has(m["episode_id"]));
    }
    saveState(state);
    return { data: q.select ? deleted : null, error: null };
  }

  return { data: null, error: null };
}

export function executeLocalRpc(
  fn: string,
  args: Record<string, unknown>,
  callerUserId?: string | null,
) {
  const state = loadState();
  if (fn === "has_role") {
    const targetUserId = String(args["_user_id"] ?? "");
    const targetRole = String(args["_role"] ?? "");
    if (!callerUserId) {
      return { data: false, error: null };
    }
    if (targetUserId !== callerUserId) {
      const callerIsAdmin = state.user_roles.some(
        (r) => r["user_id"] === callerUserId && r["role"] === "admin",
      );
      if (!callerIsAdmin) {
        return { data: false, error: null };
      }
    }
    const exists = state.user_roles.some(
      (r) => r["user_id"] === targetUserId && r["role"] === targetRole,
    );
    return { data: exists, error: null };
  }
  return { data: null, error: { message: `RPC ${fn} not found` } };
}

export function executeLocalAuth(action: string, payload: Record<string, unknown>, token?: string) {
  const state = loadState();
  const now = new Date().toISOString();

  if (action === "signUp") {
    const email = String(payload["email"] ?? "").trim().toLowerCase();
    const password = String(payload["password"] ?? "");
    const options = (payload["options"] ?? {}) as { data?: Record<string, unknown> };
    const meta = options.data ?? ((payload["data"] ?? {}) as Record<string, unknown>);
    if (!email || !password) {
      return { data: { user: null, session: null }, error: { message: "Email and password required" } };
    }
    if (password.length < 8) {
      return {
        data: { user: null, session: null },
        error: { message: "Password must be at least 8 characters" },
      };
    }
    // Anti-enumeration: do not reveal whether an account already exists for this email
    if (state.users.some((u) => u.email === email)) {
      return {
        data: {
          user: { id: "", email, identities: [], user_metadata: {}, created_at: now, app_metadata: {}, aud: "authenticated" },
          session: null,
        },
        error: null,
      };
    }
    const id = uuid();
    const user: LocalUser = {
      id,
      email,
      passwordHash: hashPassword(password),
      user_metadata: meta,
      created_at: now,
      tokenVersion: 1,
    };
    state.users.push(user);
    state.profiles.push({
      id,
      full_name: String(meta["full_name"] ?? meta["name"] ?? ""),
      phone: String(meta["phone"] ?? ""),
      email,
      avatar_url: null,
      content_preference: null,
      created_at: now,
      updated_at: now,
    });
    state.user_roles.push({ id: uuid(), user_id: id, role: "user" });
    if (process.env["NODE_ENV"] !== "production" && !state.user_roles.some((r) => r["role"] === "admin")) {
      state.user_roles.push({ id: uuid(), user_id: id, role: "admin" });
    }
    saveState(state);
    const access_token = createLocalToken({ id, email, tokenVersion: user.tokenVersion ?? 1 });
    const sessionUser = { id, email, user_metadata: meta, created_at: now, app_metadata: {}, aud: "authenticated" };
    return {
      data: {
        user: sessionUser,
        session: {
          access_token,
          token_type: "bearer",
          expires_in: LOCAL_SESSION_TTL_SECONDS,
          refresh_token: access_token,
          user: sessionUser,
        },
      },
      error: null,
    };
  }

  if (action === "signInWithPassword") {
    const email = String(payload["email"] ?? "").trim().toLowerCase();
    const password = String(payload["password"] ?? "");
    const user = state.users.find((u) => u.email === email);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return { data: { user: null, session: null }, error: { message: "Invalid login credentials" } };
    }
    const access_token = createLocalToken({
      id: user.id,
      email: user.email,
      tokenVersion: user.tokenVersion ?? 1,
    });
    const sessionUser = {
      id: user.id,
      email: user.email,
      user_metadata: user.user_metadata,
      created_at: user.created_at,
      app_metadata: {},
      aud: "authenticated",
    };
    return {
      data: {
        user: sessionUser,
        session: {
          access_token,
          token_type: "bearer",
          expires_in: LOCAL_SESSION_TTL_SECONDS,
          refresh_token: access_token,
          user: sessionUser,
        },
      },
      error: null,
    };
  }

  if (action === "getUser") {
    const t = (payload["jwt"] as string | undefined) || token;
    const claims = t ? verifyLocalToken(t) : null;
    if (!claims) return { data: { user: null }, error: { message: "Invalid token" } };
    const user = state.users.find((u) => u.id === claims.sub);
    if (!user) return { data: { user: null }, error: { message: "User not found" } };
    return {
      data: {
        user: {
          id: user.id,
          email: user.email,
          user_metadata: user.user_metadata,
          created_at: user.created_at,
          app_metadata: {},
          aud: "authenticated",
        },
      },
      error: null,
    };
  }

  if (action === "updateUser") {
    const claims = token ? verifyLocalToken(token) : null;
    if (!claims) return { data: { user: null }, error: { message: "Unauthorized" } };
    const user = state.users.find((u) => u.id === claims.sub);
    if (!user) return { data: { user: null }, error: { message: "User not found" } };
    if (payload["password"]) {
      const nextPassword = String(payload["password"]);
      if (nextPassword.length < 8) {
        return { data: { user: null }, error: { message: "Password must be at least 8 characters" } };
      }
      if (payload["current_password"] !== undefined) {
        if (!verifyPassword(String(payload["current_password"]), user.passwordHash)) {
          return { data: { user: null }, error: { message: "Current password is incorrect" } };
        }
      }
      user.passwordHash = hashPassword(nextPassword);
      user.tokenVersion = (user.tokenVersion ?? 1) + 1;
      if (Array.isArray(state.password_reset_tokens)) {
        for (const rt of state.password_reset_tokens) {
          if (rt.userId === user.id) rt.invalidated = true;
        }
      }
      saveState(state);
    }
    return { data: { user: { id: user.id, email: user.email } }, error: null };
  }

  if (action === "resetPasswordForEmail") {
    const email = String(payload["email"] ?? "").trim().toLowerCase();
    if (email) {
      createLocalPasswordResetToken(email);
    }
    // Always return generic success to prevent account enumeration
    return { data: {}, error: null };
  }

  return { data: null, error: null };
}
