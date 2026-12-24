// Shared metadata catalog for the Admin-Only Developer API Console.
// Contains ONLY public endpoint documentation, auth schemes, and safe placeholder examples (zero secrets).

export type DeveloperEndpointMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type DeveloperAuthScheme =
  | "public"
  | "bearer"
  | "bearer_device"
  | "signed_ticket"
  | "cron_secret"
  | "webhook_hmac"
  | "admin_session";

export type DeveloperEndpointGroup =
  | "Mobile & Client"
  | "Catalog & Streaming"
  | "Account & Billing"
  | "Downloads & Media"
  | "Webhooks & Cron"
  | "Health & Telemetry";

export type DeveloperEndpointParam = {
  name: string;
  in: "query" | "header" | "body" | "path";
  type: string;
  required?: boolean;
  description: string;
};

export type DeveloperEndpointDoc = {
  id: string;
  group: DeveloperEndpointGroup;
  method: DeveloperEndpointMethod;
  path: string;
  title: string;
  summary: string;
  auth: DeveloperAuthScheme;
  cachePolicy: string;
  params?: DeveloperEndpointParam[];
  responseShape: string;
  sampleBody?: Record<string, unknown>;
  notes?: string;
};

export type DeveloperTestableEndpointId =
  | "mobile_health"
  | "mobile_catalog_sample"
  | "mobile_app_update"
  | "maintenance_status"
  | "munowatch_stats";

export type DeveloperTestableEndpoint = {
  id: DeveloperTestableEndpointId;
  label: string;
  method: "GET";
  path: string;
  description: string;
};

export const DEVELOPER_TESTABLE_ENDPOINTS: readonly DeveloperTestableEndpoint[] = [
  {
    id: "mobile_health",
    label: "Platform Health",
    method: "GET",
    path: "/api/mobile/health",
    description: "Database connectivity, provider flags, catalog counts, and latency.",
  },
  {
    id: "mobile_catalog_sample",
    label: "Catalog Sample (limit=3)",
    method: "GET",
    path: "/api/mobile/catalog?limit=3",
    description: "Verifies merged catalog response, real years/genres, and poster URLs.",
  },
  {
    id: "mobile_app_update",
    label: "Android App Update Check",
    method: "GET",
    path: "/api/mobile/app-update",
    description: "Latest published mobile APK version metadata and release notes.",
  },
  {
    id: "maintenance_status",
    label: "Maintenance Status",
    method: "GET",
    path: "/api/maintenance/status",
    description: "Public maintenance mode switch and status message.",
  },
  {
    id: "munowatch_stats",
    label: "Munowatch / SoftWatch Stats",
    method: "GET",
    path: "/api/munowatch/stats",
    description: "Live translated catalog counts and sync scheduler status.",
  },
] as const;

export const DEVELOPER_AUTH_LABELS: Record<DeveloperAuthScheme, string> = {
  public: "Public",
  bearer: "Bearer Token",
  bearer_device: "Bearer + X-Device-Id",
  signed_ticket: "Signed Ticket",
  cron_secret: "CRON_SECRET",
  webhook_hmac: "Webhook Signature",
  admin_session: "Admin Session (RBAC)",
};

export const DEVELOPER_API_GROUPS: readonly DeveloperEndpointGroup[] = [
  "Health & Telemetry",
  "Catalog & Streaming",
  "Mobile & Client",
  "Account & Billing",
  "Downloads & Media",
  "Webhooks & Cron",
] as const;

export const DEVELOPER_API_ENDPOINTS: readonly DeveloperEndpointDoc[] = [
  // Health & Telemetry
  {
    id: "health-mobile",
    group: "Health & Telemetry",
    method: "GET",
    path: "/api/mobile/health",
    title: "Service & Database Health",
    summary: "Checks database connectivity, auth setup, payment/provider flags, and item counts.",
    auth: "public",
    cachePolicy: "no-store",
    responseShape:
      '{ ok, databaseConnected, authConfigured, yocinemaConfigured, marzpayConfigured, counts: { movies, series, plans, genres }, latencyMs, serverTime }',
  },
  {
    id: "maintenance-status",
    group: "Health & Telemetry",
    method: "GET",
    path: "/api/maintenance/status",
    title: "Maintenance Mode Status",
    summary: "Returns whether public maintenance mode is currently enabled.",
    auth: "public",
    cachePolicy: "no-store",
    responseShape: "{ maintenance_enabled, message, updated_at }",
  },
  {
    id: "vitals-ingest",
    group: "Health & Telemetry",
    method: "POST",
    path: "/api/vitals",
    title: "Web Vitals & Playback Metrics",
    summary: "Ingests anonymized client Web Vitals and playback startup diagnostics.",
    auth: "public",
    cachePolicy: "no-store",
    responseShape: "{ ok: true }",
  },
  {
    id: "playback-failure",
    group: "Health & Telemetry",
    method: "POST",
    path: "/api/movies/playback-failure",
    title: "Report Playback Failure",
    summary: "Logs client playback failure telemetry to help diagnose broken upstream streams.",
    auth: "bearer",
    cachePolicy: "no-store",
    responseShape: "{ ok: true }",
  },

  // Catalog & Streaming
  {
    id: "mobile-catalog",
    group: "Catalog & Streaming",
    method: "GET",
    path: "/api/mobile/catalog",
    title: "Merged Public Catalog",
    summary: "Returns published movies and series merged across live providers with weak ETag support.",
    auth: "public",
    cachePolicy: "public, max-age=30, s-maxage=120, stale-while-revalidate=300",
    params: [
      { name: "limit", in: "query", type: "number", description: "Max items per collection." },
      { name: "q", in: "query", type: "string", description: "Optional search query." },
      { name: "genre", in: "query", type: "string", description: "Filter by genre slug or name." },
      { name: "year", in: "query", type: "number", description: "Filter by release year (1900–2100)." },
    ],
    responseShape: "{ movies: Movie[], series: Series[], genres: Genre[], plans: Plan[] }",
  },
  {
    id: "mobile-stream-status",
    group: "Catalog & Streaming",
    method: "GET",
    path: "/api/mobile/stream",
    title: "Viewer Entitlement & Preview Status",
    summary: "Returns active subscription status and remaining free preview seconds.",
    auth: "bearer_device",
    cachePolicy: "no-store",
    responseShape:
      "{ hasUnlimitedAccess, reason, accessType, planName, expiresAt, previewRemaining, previewLimitSeconds }",
  },
  {
    id: "mobile-stream-resolve",
    group: "Catalog & Streaming",
    method: "POST",
    path: "/api/mobile/stream",
    title: "Authorize & Resolve Playback Stream",
    summary: "Verifies subscription/preview entitlement and returns playback URL, fallbacks, and subtitles.",
    auth: "bearer_device",
    cachePolicy: "no-store",
    params: [
      { name: "movieId", in: "body", type: "string", description: "Movie UUID, slug, or axis_m_* ID." },
      { name: "episodeId", in: "body", type: "string", description: "Episode UUID or axis_e_* ID." },
      { name: "forceRefresh", in: "body", type: "boolean", description: "Bypass short-lived stream cache." },
    ],
    sampleBody: { movieId: "psychokinesis-mw-68033", forceRefresh: false },
    responseShape:
      "{ ok, url, fallbackUrl, fallbackUrls, qualities, captions, previewRemaining, resumePosition, provider }",
  },
  {
    id: "movie-playback-web",
    group: "Catalog & Streaming",
    method: "POST",
    path: "/api/movies/$id/playback",
    title: "Web Movie Playback Resolver",
    summary: "Resolves an authorized web playback URL for a specific movie ID.",
    auth: "bearer",
    cachePolicy: "no-store",
    params: [{ name: "id", in: "path", type: "string", required: true, description: "Movie UUID or slug." }],
    responseShape: "{ ok, url, fallbackUrl, qualities, previewRemaining }",
  },
  {
    id: "munowatch-stats",
    group: "Catalog & Streaming",
    method: "GET",
    path: "/api/munowatch/stats",
    title: "Munowatch / SoftWatch Catalog Stats",
    summary: "Returns live translated movie/series counts and sync scheduler status.",
    auth: "public",
    cachePolicy: "public, max-age=60, stale-while-revalidate=300",
    responseShape: "{ ok, live: { moviesCount, seriesCount, totalItems }, today, totals, scheduler }",
  },
  {
    id: "munowatch-play",
    group: "Catalog & Streaming",
    method: "GET",
    path: "/api/munowatch/play",
    title: "Signed Munowatch Stream Proxy",
    summary: "Referer-stripped Range-supporting MP4/HLS proxy validated by HMAC ticket.",
    auth: "signed_ticket",
    cachePolicy: "private, no-store",
    params: [{ name: "ticket", in: "query", type: "string", required: true, description: "HMAC-signed playback ticket." }],
    responseShape: "Binary video/mp4 or application/vnd.apple.mpegurl stream (supports HTTP Range).",
  },
  {
    id: "mobile-sports",
    group: "Catalog & Streaming",
    method: "GET",
    path: "/api/mobile/sports",
    title: "Sports Leagues, Live & Schedule",
    summary: "Serves live sports matches, upcoming fixtures, leagues, and replays from Axis.",
    auth: "public",
    cachePolicy: "public, max-age=20",
    responseShape: "{ ok, leagues, live, fixtures, replays }",
  },

  // Mobile & Client
  {
    id: "mobile-auth",
    group: "Mobile & Client",
    method: "POST",
    path: "/api/mobile/auth",
    title: "Mobile Authentication Gateway",
    summary: "Handles sign-in, sign-up, token refresh, and session verification for native apps.",
    auth: "public",
    cachePolicy: "no-store",
    responseShape: "{ ok, session, user }",
  },
  {
    id: "mobile-app-update",
    group: "Mobile & Client",
    method: "GET",
    path: "/api/mobile/app-update",
    title: "Android App Version Check",
    summary: "Returns latest Android APK release version, changelog, and force-update flag.",
    auth: "public",
    cachePolicy: "public, max-age=120",
    responseShape: "{ versionName, versionCode, minSupportedVersionCode, downloadUrl, releaseNotes }",
  },
  {
    id: "mobile-preview-heartbeat",
    group: "Mobile & Client",
    method: "POST",
    path: "/api/mobile/preview-heartbeat",
    title: "Free Preview Heartbeat",
    summary: "Tracks server-authoritative 2-minute preview consumption during playback.",
    auth: "bearer_device",
    cachePolicy: "no-store",
    sampleBody: { action: "tick" },
    responseShape: "{ ok, remainingSeconds, expired }",
  },
  {
    id: "watch-history",
    group: "Mobile & Client",
    method: "POST",
    path: "/api/watch-history",
    title: "Sync Watch Progress",
    summary: "Saves resume position and duration for continue-watching across devices.",
    auth: "bearer",
    cachePolicy: "no-store",
    responseShape: "{ ok: true }",
  },

  // Account & Billing
  {
    id: "mobile-account",
    group: "Account & Billing",
    method: "GET",
    path: "/api/mobile/account",
    title: "Account Profile & Subscription",
    summary: "Returns authenticated user profile, active plan, and subscription expiry.",
    auth: "bearer_device",
    cachePolicy: "no-store",
    responseShape: "{ user, profile, subscription, referralCode }",
  },
  {
    id: "mobile-devices",
    group: "Account & Billing",
    method: "GET",
    path: "/api/mobile/devices",
    title: "Manage Registered Devices",
    summary: "Lists or updates bound devices enforcing single-account device limits.",
    auth: "bearer_device",
    cachePolicy: "no-store",
    responseShape: "{ devices: Device[], limit }",
  },
  {
    id: "mobile-payments",
    group: "Account & Billing",
    method: "POST",
    path: "/api/mobile/payments",
    title: "Initiate / Check Mobile Money Payment",
    summary: "Starts or polls MarzPay mobile money checkout transactions for subscription plans.",
    auth: "bearer_device",
    cachePolicy: "no-store",
    responseShape: "{ ok, transactionRef, status, expiresAt }",
  },
  {
    id: "mobile-referrals",
    group: "Account & Billing",
    method: "GET",
    path: "/api/mobile/referrals",
    title: "Referral Rewards Summary",
    summary: "Returns the caller's referral link, invite counts, and reward credits.",
    auth: "bearer_device",
    cachePolicy: "no-store",
    responseShape: "{ code, invites, qualifiedCount, rewardDays }",
  },

  // Downloads & Media
  {
    id: "download-proxy",
    group: "Downloads & Media",
    method: "GET",
    path: "/api/download",
    title: "Branded MP4 Download Proxy",
    summary: "Streams an authorized MP4 download with MovieStream logo embedding when available.",
    auth: "signed_ticket",
    cachePolicy: "private, no-store",
    params: [
      { name: "ticket", in: "query", type: "string", required: true, description: "6-hour HMAC download ticket." },
      { name: "attachment", in: "query", type: "1", description: "Forces Content-Disposition attachment." },
    ],
    responseShape: "video/mp4 binary attachment with Content-Disposition header.",
  },
  {
    id: "mobile-download",
    group: "Downloads & Media",
    method: "POST",
    path: "/api/mobile/download",
    title: "Authorize Mobile MP4 Download",
    summary: "Verifies paid entitlement and returns a signed branded MP4 download link.",
    auth: "bearer_device",
    cachePolicy: "no-store",
    responseShape: "{ ok, url, filename, contentType, expiresAt }",
  },
  {
    id: "poster-proxy",
    group: "Downloads & Media",
    method: "GET",
    path: "/api/poster",
    title: "Edge-Cached Poster Proxy",
    summary: "Proxies and caches approved movie/series artwork with long CDN TTLs.",
    auth: "public",
    cachePolicy: "public, max-age=604800, s-maxage=2592000",
    responseShape: "image/jpeg | image/webp | image/png",
  },
  {
    id: "axis-poster-proxy",
    group: "Downloads & Media",
    method: "GET",
    path: "/api/yocinema-axis/poster",
    title: "Stable Axis Poster Mirror",
    summary: "Redirects to mirrored R2/Storage URL or proxies Axis cover artwork with ETag.",
    auth: "public",
    cachePolicy: "public, max-age=604800, s-maxage=2592000",
    params: [
      { name: "k", in: "query", type: "string", required: true, description: "Validated poster cache key." },
      { name: "dp", in: "query", type: "string", description: "Optional Axis detailPath fallback." },
    ],
    responseShape: "302 redirect to CDN mirror or cached image bytes.",
  },

  // Webhooks & Cron
  {
    id: "marzpay-webhook",
    group: "Webhooks & Cron",
    method: "POST",
    path: "/api/public/marzpay/webhook",
    title: "MarzPay Payment Webhook",
    summary: "Receives verified payment settlement callbacks and activates subscriptions idempotently.",
    auth: "webhook_hmac",
    cachePolicy: "no-store",
    responseShape: "{ ok: true }",
    notes: "Signature verified server-side against MARZPAY_WEBHOOK_SECRET.",
  },
  {
    id: "cron-munowatch-sync",
    group: "Webhooks & Cron",
    method: "POST",
    path: "/api/cron/munowatch-sync",
    title: "Scheduled Catalog Sync Job",
    summary: "Triggers incremental Munowatch/SoftWatch catalog synchronization.",
    auth: "cron_secret",
    cachePolicy: "no-store",
    params: [
      { name: "Authorization", in: "header", type: "Bearer <CRON_SECRET>", required: true, description: "Server cron secret." },
    ],
    responseShape: "{ ok, moviesSynced, seriesSynced, durationMs }",
  },
  {
    id: "cron-reconcile-payments",
    group: "Webhooks & Cron",
    method: "POST",
    path: "/api/cron/reconcile-payments",
    title: "Reconcile Pending Payments",
    summary: "Polls gateway for pending payment transactions and resolves missed callbacks.",
    auth: "cron_secret",
    cachePolicy: "no-store",
    params: [
      { name: "Authorization", in: "header", type: "Bearer <CRON_SECRET>", required: true, description: "Server cron secret." },
    ],
    responseShape: "{ ok, checked, activated, failed }",
  },
  {
    id: "maintenance-admin-session",
    group: "Webhooks & Cron",
    method: "GET",
    path: "/api/maintenance/admin-session",
    title: "Admin Maintenance Bypass Check",
    summary: "Verifies whether the current signed-in session has admin privileges during maintenance.",
    auth: "admin_session",
    cachePolicy: "no-store",
    responseShape: "{ isAdmin: boolean }",
  },
];

export type DeveloperEnvGroup = {
  label: string;
  description: string;
  keys: readonly string[];
};

export const DEVELOPER_ENV_GROUPS: readonly DeveloperEnvGroup[] = [
  {
    label: "Core & Database",
    description: "Supabase authentication, database, and public site origin.",
    keys: [
      "SUPABASE_URL",
      "SUPABASE_PUBLISHABLE_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      "DATABASE_URL",
      "PUBLIC_SITE_URL",
    ],
  },
  {
    label: "Streaming Providers",
    description: "Translated (Munowatch) and Original/Sports (YoCinema Axis) upstream integrations.",
    keys: [
      "MUNOWATCH_API_BASE_URL",
      "MUNOWATCH_API_KEY",
      "MUNOWATCH_SYNC_INTERVAL_MINUTES",
      "YOCINEMA_API_BASE_URL",
      "YOCINEMA_API_KEY",
    ],
  },
  {
    label: "Storage & CDN",
    description: "Object storage and CDN delivery for mirrored posters and video assets.",
    keys: [
      "BUNNY_CDN_URL",
      "BUNNY_STREAM_LIBRARY_ID",
      "BUNNY_STREAM_API_KEY",
      "R2_ACCOUNT_ID",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "R2_BUCKET_NAME",
      "R2_PUBLIC_URL",
    ],
  },
  {
    label: "Payments & Security",
    description: "Payment gateway credentials, cron protection, and admin MFA enforcement.",
    keys: [
      "MARZPAY_API_KEY",
      "MARZPAY_API_SECRET",
      "CRON_SECRET",
      "REQUIRE_ADMIN_MFA",
    ],
  },
] as const;

export function buildCurlSnippet(baseUrl: string, endpoint: DeveloperEndpointDoc): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const lines = [`curl -X ${endpoint.method} "${cleanBase}${endpoint.path}"`];
  if (endpoint.auth === "bearer" || endpoint.auth === "bearer_device") {
    lines.push('  -H "Authorization: Bearer YOUR_ACCESS_TOKEN"');
  }
  if (endpoint.auth === "bearer_device") {
    lines.push('  -H "X-Device-Id: YOUR_DEVICE_ID"');
  }
  if (endpoint.auth === "cron_secret") {
    lines.push('  -H "Authorization: Bearer YOUR_CRON_SECRET"');
  }
  if (endpoint.method === "POST" || endpoint.method === "PUT" || endpoint.method === "PATCH") {
    lines.push('  -H "Content-Type: application/json"');
    if (endpoint.sampleBody) {
      lines.push(`  -d '${JSON.stringify(endpoint.sampleBody)}'`);
    }
  }
  return lines.join(" \\\n");
}

export function buildFetchSnippet(baseUrl: string, endpoint: DeveloperEndpointDoc): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (endpoint.auth === "bearer" || endpoint.auth === "bearer_device") {
    headers["Authorization"] = "Bearer YOUR_ACCESS_TOKEN";
  }
  if (endpoint.auth === "bearer_device") {
    headers["X-Device-Id"] = "YOUR_DEVICE_ID";
  }
  if (endpoint.auth === "cron_secret") {
    headers["Authorization"] = "Bearer YOUR_CRON_SECRET";
  }
  if (endpoint.method === "POST" || endpoint.method === "PUT" || endpoint.method === "PATCH") {
    headers["Content-Type"] = "application/json";
  }
  const hasHeaders = Object.keys(headers).length > 0;
  const parts = [`method: "${endpoint.method}"`];
  if (hasHeaders) {
    parts.push(`headers: ${JSON.stringify(headers, null, 2).replace(/\n/g, "\n  ")}`);
  }
  if (endpoint.sampleBody) {
    parts.push(`body: JSON.stringify(${JSON.stringify(endpoint.sampleBody)})`);
  }
  return `const res = await fetch("${cleanBase}${endpoint.path}", {\n  ${parts.join(",\n  ")},\n});\nconst data = await res.json();`;
}
